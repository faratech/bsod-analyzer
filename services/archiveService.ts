/**
 * Client-side service for server-side archive extraction (.7z, .rar)
 */

import { handleSessionError, initializeSession } from '../utils/sessionManager';
import { dataUseHeaders } from '../utils/dataUse';
import { ARCHIVE_EXTENSIONS } from '../shared/ingestPolicy.js';
import { extractZipSafely } from '../utils/zipSecurity';

const SERVER_ARCHIVE_EXTENSIONS = ARCHIVE_EXTENSIONS.filter(ext => ext !== '.zip');

/**
 * Check if a file needs server-side extraction (7z or RAR)
 */
export function isServerSideArchive(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return SERVER_ARCHIVE_EXTENSIONS.some(ext => lower.endsWith(ext));
}

/**
 * Upload an archive to the server for extraction, returns extracted .dmp Files
 */
export async function extractArchiveServerSide(file: File): Promise<File[]> {
  const formData = new FormData();
  formData.append('file', file);

  const request = () => fetch('/api/extract-archive', {
    method: 'POST',
    credentials: 'include',
    headers: dataUseHeaders(),
    body: formData
  });

  let response = await request();
  if (response.status === 401) {
    // An expired session is renewed and the upload retried once (issue #215).
    const result = await response.json().catch(() => ({}));
    if (!handleSessionError(result) || !await initializeSession(true)) {
      throw new Error(`Your session expired. Complete the security check again, then add ${file.name} once more.`);
    }
    response = await request();
  }

  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new Error(result.error || 'Failed to extract archive');
  }

  const payload = await response.arrayBuffer();

  // The returned ZIP is server-produced, but it is still untrusted input to
  // this tab: validate entry sizes/count before materializing anything, the
  // same way user-supplied ZIPs are handled (issue #81).
  const returnedZip = new File([payload], 'extracted-dumps.zip', { type: 'application/zip' });
  // extractZipSafely validates the entries, then inflates them one at a time
  // with a running byte counter bounded by each declared size (issue #233).
  const { files, errors } = await extractZipSafely(returnedZip);
  if (errors.length > 0) {
    throw new Error(errors[0] || 'Server returned an invalid archive');
  }
  return files;
}
