import { useCallback } from 'react';
import { DumpFile, FileStatus } from '../types';
import { extractZipSafely } from '../utils/zipSecurity';
import { SECURITY_CONFIG } from '../config/security';
import { validateDumpFile } from '../utils/dumpParser';
import { useError } from './useError';
import { FILE_SIZE_THRESHOLDS } from '../constants';
import { checkCacheStatus } from '../services/windbgService';
import { extractArchiveServerSide } from '../services/archiveService';
import { detectArchiveType, isArchiveFileName, isDumpFileName } from '../shared/ingestPolicy.js';
import { countBatchFiles, TOO_MANY_FILES_MESSAGE } from '../utils/fileValidation';

const DUMP_TYPE_THRESHOLD = FILE_SIZE_THRESHOLDS.MINIDUMP;

function createDumpFileId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function getDumpFileSignature(dumpFile: DumpFile): string {
    const sourcePath = dumpFile.sourcePath || dumpFile.displayName || dumpFile.file.name;
    return `${sourcePath}\0${dumpFile.file.size}\0${dumpFile.file.lastModified}`;
}

export const useFileProcessor = () => {
    const { error, setError, clearError } = useError();

    const processFiles = useCallback(async (
        acceptedFiles: File[], 
        currentFileCount: number = 0,
        onFileProcessed?: (dumpType: string, fileSize: number) => void
    ): Promise<DumpFile[]> => {
        clearError();
        const newDumpFiles: DumpFile[] = [];

        for (const file of acceptedFiles) {
            const processFile = async (f: File) => {
                if (currentFileCount + newDumpFiles.length >= SECURITY_CONFIG.file.maxFileCount) {
                    setError(TOO_MANY_FILES_MESSAGE);
                    return;
                }
                // Read file to validate format
                try {
                    if (f.size < 32) {
                        setError(`File is too small to be a valid dump file (${f.size} bytes)`);
                        return;
                    }
                    const slice = f.slice(0, 4096);
                    const buffer = await slice.arrayBuffer();
                    const validation = validateDumpFile(buffer, f.name);
                    
                    if (!validation.isValid) {
                        setError(validation.error || 'Invalid file format');
                        return;
                    }
                    const dumpType = f.size > DUMP_TYPE_THRESHOLD ? 'kernel' : 'minidump';
                    const sourcePath = (f as File & { sourcePath?: string }).sourcePath || f.webkitRelativePath || f.name;
                    newDumpFiles.push({
                        id: createDumpFileId(),
                        file: f,
                        displayName: sourcePath,
                        sourcePath,
                        status: FileStatus.PENDING,
                        dumpType: dumpType,
                    });
                    if (onFileProcessed) {
                        onFileProcessed(dumpType, f.size);
                    }
                } catch (e) {
                    console.error("Error validating file:", e);
                    setError(`Error processing file ${f.name}: ${e instanceof Error ? e.message : String(e)}`);
                }
            };

            let archiveType: string | null = null;
            if (isArchiveFileName(file.name)) {
                const header = new Uint8Array(await file.slice(0, 8).arrayBuffer());
                archiveType = detectArchiveType(header);
            }

            if (archiveType === 'zip') {
                try {
                    const { files: extractedFiles, errors } = await extractZipSafely(file);

                    if (errors.length > 0) {
                        console.error("Errors processing zip file:", errors);
                        setError(errors.join('\n'));
                    }

                    // Check if extracting these files would exceed our limits
                    const totalFiles = currentFileCount + newDumpFiles.length + extractedFiles.length;
                    if (totalFiles > SECURITY_CONFIG.file.maxFileCount) {
                        setError(TOO_MANY_FILES_MESSAGE);
                        continue;
                    }

                    for (const extractedFile of extractedFiles) {
                        await processFile(extractedFile);
                    }
                } catch (e) {
                    console.error("Error processing zip file:", e);
                    setError(`Error processing ZIP file: ${file.name}`);
                }
            } else if (archiveType === '7z' || archiveType === 'rar') {
                try {
                    const extractedFiles = await extractArchiveServerSide(file);

                    if (extractedFiles.length === 0) {
                        setError(`No dump files found in archive: ${file.name}`);
                        continue;
                    }

                    const totalFiles = currentFileCount + newDumpFiles.length + extractedFiles.length;
                    if (totalFiles > SECURITY_CONFIG.file.maxFileCount) {
                        setError(TOO_MANY_FILES_MESSAGE);
                        continue;
                    }

                    for (const extractedFile of extractedFiles) {
                        await processFile(extractedFile);
                    }
                } catch (e) {
                    console.error("Error processing archive:", e);
                    setError(e instanceof Error ? e.message : `Error processing archive: ${file.name}`);
                }
            } else if (isArchiveFileName(file.name)) {
                setError(`Invalid or unsupported archive format: ${file.name}`);
            } else if (isDumpFileName(file.name)) {
                await processFile(file);
            } else {
                setError(`Invalid file type: ${file.name}. Please upload .dmp, .mdmp, .hdmp, .kdmp files or .zip, .7z, .rar archives containing them.`);
            }
        }

        // Check cache status for all processed files
        if (newDumpFiles.length > 0) {
            try {
                const files = newDumpFiles.map(df => df.file);
                const cacheStatus = await checkCacheStatus(files);

                // Update files with cache info
                for (const dumpFile of newDumpFiles) {
                    const status = cacheStatus.get(dumpFile.file);
                    if (status) {
                        dumpFile.fileHash = status.hash;
                        dumpFile.knownCached = status.cached;
                    }
                }
            } catch (e) {
                console.error('Error checking cache status:', e);
                // Continue without cache info - not critical
            }
        }

        return newDumpFiles;
    }, []);

    const addFilesToState = useCallback((
        newFiles: DumpFile[],
        existingFiles: DumpFile[],
        options?: { suppressError?: boolean }
    ): DumpFile[] => {
        const existingSignatures = new Set(existingFiles.map(getDumpFileSignature));
        const uniqueNewFiles = newFiles.filter(df => {
            const signature = getDumpFileSignature(df);
            if (existingSignatures.has(signature)) return false;
            existingSignatures.add(signature);
            return true;
        });
        // Authoritative batch cap, enforced against the fresh list: overlapping
        // add batches (two quick drops, or a drop while an archive is still
        // extracting) each checked a render-time count in processFile and could
        // both pass it, so the cap has to hold here where existingFiles is
        // current. processFile keeps its early check for immediate UX feedback.
        // Only pending/analyzing files count: finished results do not (#370).
        const room = Math.max(0, SECURITY_CONFIG.file.maxFileCount - countBatchFiles(existingFiles));
        if (uniqueNewFiles.length > room) {
            uniqueNewFiles.length = room;
            // Callers invoking addFilesToState inside a setState updater pass
            // suppressError: true and report the limit error outside the updater.
            if (!options?.suppressError) {
                setError(TOO_MANY_FILES_MESSAGE);
            }
        }
        return [...existingFiles, ...uniqueNewFiles];
    }, [setError]);

    return {
        processFiles,
        addFilesToState,
        error,
        setError,
        DUMP_TYPE_THRESHOLD
    };
};
