import React, { useEffect, useRef, useState } from 'react';
import { DumpFile, FileStatus } from '../types';
import Loader from './Loader';
import { FileIcon, ZipIcon, ChevronDownIcon, ChevronUpIcon, ClipboardIcon, DownloadIcon, ShareIcon, TwitterIcon, CheckIcon, CloseIcon } from './Icons';
import { generateForumReport, generateMarkdownReport, getReportFacts } from '../utils/reportFacts';
import RelatedDiscussions from './RelatedDiscussions';
import { formatFileSize } from '../utils/formatFileSize';

// Disclosure toggle for the Call Stack / Raw WinDBG Output headings (issue
// #156): a real <button> inside the <h3>, so it is focusable and opens with
// Enter/Space while the heading stays navigable. Styled to look like the
// heading text it sits in.
const SECTION_TOGGLE_STYLE: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: '0.35rem',
    width: '100%',
    padding: 0,
    margin: 0,
    border: 'none',
    background: 'none',
    font: 'inherit',
    color: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    userSelect: 'none',
};

// Dump data (hex values, module and symbol names, FAST_FAIL_* codes, build
// strings) comes as long unbroken tokens that are wider than a phone-width
// card: let them break anywhere, and let flex/grid items shrink (#332, #339).
const BREAK_ANYWHERE: React.CSSProperties = { overflowWrap: 'anywhere', minWidth: 0 };

interface AnalysisReportCardProps {
    dumpFile: DumpFile;
    onRetry?: () => void;
    /** Removes this finished or failed result from the page (issue #370). */
    onRemove?: () => void;
    /** Data-use terms unchecked: Retry is shown disabled, like the Analyze button. */
    retryDisabled?: boolean;
    style?: React.CSSProperties;
}

const AnalysisReportCard: React.FC<AnalysisReportCardProps> = ({ dumpFile, onRetry, onRemove, retryDisabled = false, style }) => {
    const [isExpanded, setIsExpanded] = useState(dumpFile.status !== FileStatus.PENDING);
    const [copySuccess, setCopySuccess] = useState<boolean>(false);
    const [forumCopySuccess, setForumCopySuccess] = useState<boolean>(false);
    const [showCallStack, setShowCallStack] = useState<boolean>(false);
    const [showRawOutput, setShowRawOutput] = useState<boolean>(false);
    const mountedRef = useRef(true);
    const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const forumCopyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const displayName = dumpFile.displayName || dumpFile.file.name;
    const reportFacts = getReportFacts(dumpFile);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            if (copyTimeoutRef.current !== null) {
                clearTimeout(copyTimeoutRef.current);
                copyTimeoutRef.current = null;
            }
            if (forumCopyTimeoutRef.current !== null) {
                clearTimeout(forumCopyTimeoutRef.current);
                forumCopyTimeoutRef.current = null;
            }
        };
    }, []);

    const handleCopy = () => {
        if (copySuccess || !dumpFile.report) return;
        const markdownContent = generateMarkdownReport(dumpFile);
        navigator.clipboard.writeText(markdownContent).then(() => {
            if (!mountedRef.current) return;
            setCopySuccess(true);
            if (copyTimeoutRef.current !== null) clearTimeout(copyTimeoutRef.current);
            copyTimeoutRef.current = setTimeout(() => {
                copyTimeoutRef.current = null;
                setCopySuccess(false);
            }, 2000);
        }).catch(err => {
            if (!mountedRef.current) return;
            console.error('Failed to copy text: ', err);
            alert('Failed to copy report to clipboard.');
        });
    };

    const handleCopyForum = () => {
        if (forumCopySuccess || !dumpFile.report) return;
        const forumContent = generateForumReport(dumpFile);
        navigator.clipboard.writeText(forumContent).then(() => {
            if (!mountedRef.current) return;
            setForumCopySuccess(true);
            if (forumCopyTimeoutRef.current !== null) clearTimeout(forumCopyTimeoutRef.current);
            forumCopyTimeoutRef.current = setTimeout(() => {
                forumCopyTimeoutRef.current = null;
                setForumCopySuccess(false);
            }, 2000);
        }).catch(err => {
            if (!mountedRef.current) return;
            console.error('Failed to copy forum summary: ', err);
            alert('Failed to copy forum summary to clipboard.');
        });
    };
    
    const handleExport = () => {
        if (!dumpFile.report) return;
        const markdownContent = generateMarkdownReport(dumpFile);
        const blob = new Blob([markdownContent], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${displayName.split('/').pop()!.replace(/\.[^/.]+$/, "")}-analysis.md`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    };

    const getShareUrl = (): string => {
        const canonicalLink = document.querySelector<HTMLLinkElement>("link[rel='canonical']");
        return canonicalLink ? canonicalLink.href : window.location.href;
    };

    const handleShare = async () => {
        if (navigator.share && dumpFile.report) {
            const shareUrl = getShareUrl();
            const shareText = `BSOD Analysis for ${displayName}:\n\nSummary: ${reportFacts?.title || dumpFile.report.summary}\n\nProbable Cause: ${reportFacts?.primaryCause || dumpFile.report.probableCause}\n\nCheck out the BSOD AI Analyzer.`;
            try {
                await navigator.share({
                    title: `BSOD Analysis: ${displayName}`,
                    text: shareText,
                    url: shareUrl,
                });
            } catch (error) {
                console.error('Error sharing:', error);
            }
        }
    };
    
    const handleShareToX = () => {
        if (!dumpFile.report) return;
        const shareUrl = getShareUrl();
        const text = `My PC crashed, but the BSOD AI Analyzer gave me this diagnosis: "${reportFacts?.title || dumpFile.report.summary}" Check out the tool:`;
        const url = `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(shareUrl)}`;
        window.open(url, '_blank', 'noopener,noreferrer');
    };


    const FileTypeIcon = dumpFile.file.name.toLowerCase().endsWith('.zip') ? ZipIcon : FileIcon;

    const getStatusBadge = () => {
        switch (dumpFile.status) {
            case FileStatus.ANALYZED: return <div className="result-status status-completed">Completed</div>;
            case FileStatus.ERROR: return <div className="result-status status-error">Error</div>;
            case FileStatus.ANALYZING: return <div className="result-status status-analyzing" style={{display: 'flex', alignItems: 'center', gap: '0.5rem'}}><Loader /> Analyzing</div>;
            default: return <div className="result-status status-pending">Pending</div>;
        }
    }

    const renderContent = () => {
        switch (dumpFile.status) {
            case FileStatus.ANALYZING:
                 return <div style={{display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '2rem'}}><Loader /><span style={{marginLeft: '1rem', color: 'var(--text-secondary)'}}>Analyzing...</span></div>;
            case FileStatus.ERROR:
                return (
                    <div style={{padding: '1.5rem', color: 'var(--text-primary)'}}>
                        <p><strong>Analysis Failed</strong></p>
                        <p style={{color: 'var(--text-secondary)'}}>{dumpFile.error}</p>
                        {onRetry && (
                            <button
                                className="btn btn-primary"
                                onClick={retryDisabled ? undefined : onRetry}
                                disabled={retryDisabled}
                                title={retryDisabled ? 'Check "I agree to the Terms of Use and Privacy Policy" to retry' : undefined}
                                style={{marginTop: '1rem'}}
                            >
                                &#x21BB; Retry Analysis
                            </button>
                        )}
                    </div>
                );
            case FileStatus.ANALYZED:
                if (!dumpFile.report) return null;
                const { bugCheck, crashLocation, registers, loadedModules, driverWarnings, hardwareError, parameterAnalysis, failureBucketId, symbolName, systemInfo, callStack, rawWinDbgOutput } = dumpFile.report;


                return (
                    <div style={{padding: '1.5rem'}}>

                        {/* Local analysis fallback notice */}
                        {dumpFile.analysisMethod === 'local' && (
                            <div style={{
                                backgroundColor: 'rgba(59, 130, 246, 0.1)',
                                border: '1px solid rgba(59, 130, 246, 0.3)',
                                borderRadius: '0.5rem',
                                padding: '0.75rem 1rem',
                                marginBottom: '1.5rem',
                                fontSize: '0.85rem',
                                color: 'var(--text-secondary)',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '0.5rem'
                            }}>
                                <span style={{fontSize: '1rem', flexShrink: 0}}>&#x2139;</span>
                                Analyzed with AI fallback using local or sampled dump evidence because WinDBG was unavailable. Results may be less detailed.
                            </div>
                        )}

                        <div className="report-actions">
                            <button
                                className={`action-btn labeled ${copySuccess ? "copied" : ""}`}
                                onClick={handleCopy}
                                title={copySuccess ? "Copied!" : "Copy Report to Clipboard"}
                                aria-label={copySuccess ? "Copied report to clipboard" : "Copy report to clipboard"}
                            >
                                {copySuccess ? <CheckIcon /> : <ClipboardIcon />}
                                <span>Copy Report</span>
                            </button>
                            <button
                                className={`action-btn labeled ${forumCopySuccess ? "copied" : ""}`}
                                onClick={handleCopyForum}
                                title={forumCopySuccess ? "Copied!" : "Copy forum-safe summary"}
                                aria-label={forumCopySuccess ? "Copied forum-safe summary to clipboard" : "Copy forum-safe summary to clipboard"}
                            >
                                {forumCopySuccess ? <CheckIcon /> : <ClipboardIcon />}
                                <span>Copy for Forum</span>
                            </button>
                            <button className="action-btn" onClick={handleExport} title="Export as Markdown (.md)" aria-label="Export report as markdown file">
                                <DownloadIcon />
                            </button>
                            {typeof navigator.share === 'function' && (
                                <button className="action-btn" onClick={handleShare} title="Share Report" aria-label="Share report">
                                    <ShareIcon />
                                </button>
                            )}
                            <button className="action-btn" onClick={handleShareToX} title="Share on X" aria-label="Share report on X">
                                <TwitterIcon />
                            </button>
                        </div>

                        {reportFacts && (
                            <section className="report-overview" aria-label="Crash summary">
                                <div className="report-overview-header">
                                    <div className="report-overview-title-group">
                                        <div className="report-meta-row">
                                            <span className={`report-confidence confidence-${reportFacts.evidenceSource}`}>
                                                {reportFacts.confidenceLabel}
                                            </span>
                                            <span className="analysis-method-chip">{reportFacts.analysisMethodLabel}</span>
                                        </div>
                                        <h2 className="report-title">{reportFacts.title}</h2>
                                    </div>
                                </div>

                                <div className="report-overview-grid">
                                    <div className="report-cause-panel">
                                        <div className="report-section-label">Likely cause</div>
                                        <p>{reportFacts.primaryCause}</p>
                                        <div className="culprit-line">
                                            <span>Culprit</span>
                                            <code>{reportFacts.culprit}</code>
                                        </div>
                                    </div>

                                    {reportFacts.topActions.length > 0 && (
                                        <div className="report-actions-panel">
                                            <div className="report-section-label">Next steps</div>
                                            <ol>
                                                {reportFacts.topActions.map((action, index) => (
                                                    <li key={`${index}-${action}`}>{action}</li>
                                                ))}
                                            </ol>
                                        </div>
                                    )}
                                </div>

                                {reportFacts.forcedCrash && <p className="report-forced" role="note">{reportFacts.forcedCrash}</p>}

                                {reportFacts.facts.length > 0 && (
                                    <div className="crash-facts-grid">
                                        {reportFacts.facts.map(fact => (
                                            <div className="crash-fact" key={`${fact.label}-${fact.value}`}>
                                                <span className="crash-fact-label">{fact.label}</span>
                                                <span className={`crash-fact-value ${fact.mono ? 'mono' : ''}`}>{fact.value}</span>
                                            </div>
                                        ))}
                                    </div>
                                )}

                                <p className="report-caveat">{reportFacts.caveat}</p>
                            </section>
                        )}

                        <RelatedDiscussions dumpFile={dumpFile} />

                        {/* Bug Check Header */}
                        {bugCheck && (
                            <div style={{
                                backgroundColor: 'var(--status-error-bg)',
                                border: '1px solid var(--status-error)',
                                borderRadius: '0.5rem',
                                padding: '1rem',
                                marginBottom: '1.5rem'
                            }}>
                                <div style={{display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap', minWidth: 0}}>
                                    <span style={{
                                        fontFamily: 'Jetbrains Mono, monospace',
                                        fontSize: '1.25rem',
                                        fontWeight: 'bold',
                                        color: 'var(--status-error)'
                                    }}>{bugCheck.code}</span>
                                    {/* One unbroken token (SYSTEM_THREAD_EXCEPTION_NOT_HANDLED_M)
                                        wider than a phone-width card: let it break (#332). */}
                                    <span style={{
                                        fontSize: '1.1rem',
                                        fontWeight: '600',
                                        color: 'var(--text-primary)',
                                        overflowWrap: 'anywhere',
                                        minWidth: 0
                                    }}>{bugCheck.name}</span>
                                </div>
                                {bugCheck.parameters && bugCheck.parameters.length > 0 && (
                                    <div style={{marginTop: '0.75rem', fontSize: '0.875rem'}}>
                                        {bugCheck.parameters.map((param, i) => (
                                            // Wraps so the meaning drops under the value on a
                                            // phone; both may break inside their token (#339).
                                            <div key={i} style={{
                                                display: 'flex',
                                                flexWrap: 'wrap',
                                                gap: '0.125rem 0.5rem',
                                                marginTop: '0.25rem',
                                                color: 'var(--text-secondary)'
                                            }}>
                                                <span style={{fontFamily: 'Jetbrains Mono, monospace', minWidth: '140px', maxWidth: '100%', overflowWrap: 'anywhere'}}>{param.value}</span>
                                                <span style={{color: 'var(--text-secondary)'}}>→</span>
                                                <span style={{flex: '1 1 12rem', ...BREAK_ANYWHERE}}>{param.meaning}</span>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Failure Bucket ID - Crash signature */}
                        {failureBucketId && (
                            <div style={{
                                backgroundColor: 'var(--bg-secondary)',
                                border: '1px solid var(--border-primary)',
                                borderRadius: '0.5rem',
                                padding: '0.75rem 1rem',
                                marginBottom: '1.5rem',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '0.5rem'
                            }}>
                                <span style={{color: 'var(--text-tertiary)', fontSize: '0.85rem', flexShrink: 0}}>Failure Bucket:</span>
                                <span style={{
                                    fontFamily: 'Jetbrains Mono, monospace',
                                    fontSize: '0.85rem',
                                    color: 'var(--text-primary)',
                                    wordBreak: 'break-all'
                                }}>{failureBucketId}</span>
                                <button
                                    onClick={() => { navigator.clipboard?.writeText(failureBucketId).catch(() => {}); }}
                                    style={{
                                        background: 'none',
                                        border: 'none',
                                        cursor: 'pointer',
                                        padding: '0.25rem',
                                        color: 'var(--text-tertiary)',
                                        marginLeft: 'auto',
                                        flexShrink: 0
                                    }}
                                    title="Copy failure bucket ID"
                                >
                                    <ClipboardIcon />
                                </button>
                            </div>
                        )}

                        {/* Symbol Name and Process Info */}
                        {(symbolName || systemInfo?.processName) && (
                            <div style={{
                                backgroundColor: 'var(--bg-secondary)',
                                borderRadius: '0.5rem',
                                padding: '0.75rem 1rem',
                                marginBottom: '1.5rem',
                                border: '1px solid var(--border-primary)',
                                display: 'flex',
                                gap: '1.5rem',
                                flexWrap: 'wrap',
                                fontSize: '0.85rem'
                            }}>
                                {systemInfo?.processName && (
                                    <div style={{display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0}}>
                                        <span style={{color: 'var(--text-tertiary)', flexShrink: 0}}>Process:</span>
                                        <span style={{
                                            fontFamily: 'Jetbrains Mono, monospace',
                                            color: 'var(--text-primary)',
                                            fontWeight: '500',
                                            ...BREAK_ANYWHERE
                                        }}>{systemInfo.processName}</span>
                                    </div>
                                )}
                                {symbolName && (
                                    <div style={{display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0, flex: 1}}>
                                        <span style={{color: 'var(--text-tertiary)', flexShrink: 0}}>Symbol:</span>
                                        <span style={{
                                            fontFamily: 'Jetbrains Mono, monospace',
                                            color: 'var(--brand-primary)',
                                            fontWeight: '500',
                                            wordBreak: 'break-all'
                                        }}>{symbolName}</span>
                                    </div>
                                )}
                                {systemInfo?.windowsVersion && (
                                    <div style={{display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0}}>
                                        <span style={{color: 'var(--text-tertiary)', flexShrink: 0}}>Windows:</span>
                                        <span style={{color: 'var(--text-secondary)', ...BREAK_ANYWHERE}}>{systemInfo.windowsVersion}</span>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Parameter Analysis from AI */}
                        {parameterAnalysis && parameterAnalysis.length > 0 && (
                            <div style={{
                                backgroundColor: 'var(--bg-secondary)',
                                borderRadius: '0.5rem',
                                padding: '1rem',
                                marginBottom: '1.5rem',
                                border: '1px solid var(--border-primary)'
                            }}>
                                <h3 style={{
                                    margin: '0 0 0.75rem 0',
                                    fontSize: '0.9rem',
                                    color: 'var(--text-secondary)',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.5rem'
                                }}>
                                    🔍 Parameter Analysis
                                </h3>
                                <div style={{display: 'flex', flexDirection: 'column', gap: '0.5rem'}}>
                                    {parameterAnalysis.map((param, i) => (
                                        <div key={i} style={{
                                            display: 'grid',
                                            gridTemplateColumns: 'auto minmax(0, 1fr)',
                                            gap: '0.5rem 1rem',
                                            padding: '0.5rem',
                                            backgroundColor: 'var(--bg-primary)',
                                            borderRadius: '0.375rem',
                                            fontSize: '0.85rem',
                                            overflowWrap: 'anywhere'
                                        }}>
                                            <span style={{
                                                fontFamily: 'Jetbrains Mono, monospace',
                                                color: 'var(--brand-primary)',
                                                fontWeight: '600'
                                            }}>{param.rawValue}</span>
                                            <span style={{color: 'var(--text-primary)', fontWeight: '500'}}>{param.decoded}</span>
                                            <span style={{color: 'var(--text-tertiary)', fontSize: '0.8rem'}}>{param.parameter}</span>
                                            <span style={{color: 'var(--text-secondary)', fontSize: '0.8rem'}}>{param.significance}</span>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* Hardware Error Alert */}
                        {hardwareError && hardwareError.isHardwareError && (
                            <div style={{
                                backgroundColor: 'rgba(220, 38, 38, 0.1)',
                                border: '2px solid #dc2626',
                                borderRadius: '0.5rem',
                                padding: '1rem',
                                marginBottom: '1.5rem'
                            }}>
                                <h3 style={{
                                    margin: '0 0 0.75rem 0',
                                    fontSize: '1rem',
                                    color: '#dc2626',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.5rem'
                                }}>
                                    <span style={{fontSize: '1.25rem'}}>🔥</span>
                                    Hardware Error Detected
                                    <span style={{
                                        backgroundColor: '#dc2626',
                                        color: 'white',
                                        padding: '0.15rem 0.5rem',
                                        borderRadius: '0.25rem',
                                        fontSize: '0.7rem',
                                        fontWeight: '600',
                                        textTransform: 'uppercase'
                                    }}>{hardwareError.severity}</span>
                                </h3>
                                <div style={{
                                    display: 'grid',
                                    gridTemplateColumns: 'auto minmax(0, 1fr)',
                                    gap: '0.5rem 1rem',
                                    fontSize: '0.875rem',
                                    marginBottom: '0.75rem',
                                    overflowWrap: 'anywhere'
                                }}>
                                    <span style={{color: 'var(--text-tertiary)'}}>Error Type:</span>
                                    <span style={{color: 'var(--text-primary)', fontWeight: '500'}}>{hardwareError.errorType}</span>
                                    <span style={{color: 'var(--text-tertiary)'}}>Component:</span>
                                    <span style={{color: 'var(--text-primary)', fontWeight: '500'}}>{hardwareError.component}</span>
                                </div>
                                {hardwareError.details?.length > 0 && (
                                    <div style={{
                                        backgroundColor: 'var(--bg-primary)',
                                        padding: '0.75rem',
                                        borderRadius: '0.375rem',
                                        fontSize: '0.8rem',
                                        fontFamily: 'Jetbrains Mono, monospace',
                                        color: 'var(--text-secondary)',
                                        marginBottom: '0.75rem',
                                        maxHeight: '120px',
                                        overflowY: 'auto',
                                        overflowWrap: 'anywhere'
                                    }}>
                                        {hardwareError.details.slice(0, 5).map((detail, i) => (
                                            <div key={i}>{detail}</div>
                                        ))}
                                    </div>
                                )}
                                <div style={{
                                    fontSize: '0.8rem',
                                    color: '#dc2626',
                                    fontWeight: '500'
                                }}>
                                    This error indicates a likely hardware problem. See recommendations below.
                                </div>
                            </div>
                        )}

                        {/* Crash Location */}
                        {crashLocation && (
                            <div style={{
                                backgroundColor: 'var(--bg-secondary)',
                                borderRadius: '0.5rem',
                                padding: '1rem',
                                marginBottom: '1.5rem',
                                border: '1px solid var(--border-primary)'
                            }}>
                                <h3 style={{margin: '0 0 0.5rem 0', fontSize: '0.9rem', color: 'var(--text-secondary)'}}>Crash Location</h3>
                                <div style={{display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap'}}>
                                    <span style={{
                                        backgroundColor: 'var(--brand-primary)',
                                        color: 'white',
                                        padding: '0.25rem 0.75rem',
                                        borderRadius: '0.25rem',
                                        fontWeight: '600',
                                        fontSize: '0.95rem',
                                        maxWidth: '100%',
                                        ...BREAK_ANYWHERE
                                    }}>{crashLocation.module}</span>
                                    <span style={{fontFamily: 'Jetbrains Mono, monospace', fontSize: '0.85rem', color: 'var(--text-secondary)', ...BREAK_ANYWHERE}}>
                                        at {crashLocation.address}{crashLocation.offset && ` (${crashLocation.offset})`}
                                    </span>
                                    <button
                                        onClick={() => { navigator.clipboard?.writeText(crashLocation.module).catch(() => {}); }}
                                        style={{
                                            background: 'none',
                                            border: 'none',
                                            cursor: 'pointer',
                                            padding: '0.25rem',
                                            color: 'var(--text-tertiary)'
                                        }}
                                        title="Copy driver name"
                                    >
                                        <ClipboardIcon />
                                    </button>
                                </div>
                            </div>
                        )}

                        {/* Driver Warnings - filter out malformed entries */}
                        {(() => {
                            const validWarnings = (driverWarnings || []).filter(w =>
                                w.driverName?.trim() && w.displayName?.trim() && w.manufacturer?.trim()
                            );
                            return validWarnings.length > 0 && (
                            <div style={{
                                backgroundColor: 'var(--bg-secondary)',
                                border: '1px solid var(--status-warning)',
                                borderRadius: '0.5rem',
                                padding: '1rem',
                                marginBottom: '1.5rem'
                            }}>
                                <h3 style={{
                                    margin: '0 0 0.75rem 0',
                                    fontSize: '0.95rem',
                                    color: 'var(--status-warning)',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.5rem'
                                }}>
                                    <span style={{fontSize: '1.1rem'}}>⚠</span>
                                    Known Problematic Drivers Detected
                                </h3>
                                <div style={{display: 'flex', flexDirection: 'column', gap: '0.75rem'}}>
                                    {validWarnings.slice(0, 3).map((warning, i) => (
                                        <div key={i} style={{
                                            backgroundColor: 'var(--bg-primary)',
                                            padding: '0.75rem',
                                            borderRadius: '0.375rem',
                                            overflowWrap: 'anywhere',
                                            border: warning.isAssociatedWithBugCheck ? '1px solid var(--status-error)' : '1px solid var(--border-primary)'
                                        }}>
                                            <div style={{display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.5rem', minWidth: 0}}>
                                                <span style={{
                                                    fontFamily: 'Jetbrains Mono, monospace',
                                                    fontWeight: '600',
                                                    color: warning.isAssociatedWithBugCheck ? 'var(--status-error)' : 'var(--text-primary)',
                                                    overflowWrap: 'anywhere',
                                                    minWidth: 0
                                                }}>{warning.driverName}</span>
                                                {warning.category && (
                                                <span style={{
                                                    backgroundColor: 'var(--bg-secondary)',
                                                    padding: '0.1rem 0.5rem',
                                                    borderRadius: '0.25rem',
                                                    fontSize: '0.7rem',
                                                    color: 'var(--text-tertiary)'
                                                }}>{warning.category}</span>
                                                )}
                                                {warning.isAssociatedWithBugCheck && (
                                                    <span style={{
                                                        backgroundColor: 'var(--status-error)',
                                                        color: 'var(--on-status-error)',
                                                        padding: '0.1rem 0.4rem',
                                                        borderRadius: '0.2rem',
                                                        fontSize: '0.65rem',
                                                        fontWeight: '600'
                                                    }}>RELATED TO CRASH</span>
                                                )}
                                            </div>
                                            <div style={{fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.5rem'}}>
                                                {warning.displayName}{warning.manufacturer ? ` — ${warning.manufacturer}` : ''}
                                            </div>
                                            {warning.issues && warning.issues.length > 0 && (
                                            <ul style={{
                                                margin: 0,
                                                paddingLeft: '1.25rem',
                                                fontSize: '0.8rem',
                                                color: 'var(--text-secondary)'
                                            }}>
                                                {warning.issues.slice(0, 2).map((issue, j) => (
                                                    <li key={j}>{issue}</li>
                                                ))}
                                            </ul>
                                            )}
                                            {warning.recommendations && warning.recommendations.length > 0 && (
                                                <div style={{
                                                    marginTop: '0.5rem',
                                                    fontSize: '0.75rem',
                                                    color: 'var(--brand-primary)'
                                                }}>
                                                    💡 {warning.recommendations[0]}
                                                </div>
                                            )}
                                        </div>
                                    ))}
                                </div>
                                {validWarnings.length > 3 && (
                                    <div style={{
                                        marginTop: '0.5rem',
                                        fontSize: '0.8rem',
                                        color: 'var(--text-tertiary)'
                                    }}>
                                        +{validWarnings.length - 3} more problematic drivers detected
                                    </div>
                                )}
                            </div>
                            );
                        })()}

                        {/* Register Context */}
                        {registers && Object.keys(registers).length > 0 && (
                            <div style={{marginTop: '1.5rem'}}>
                                <h3>CPU Registers at Crash</h3>
                                <div style={{
                                    display: 'grid',
                                    gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))',
                                    gap: '0.5rem',
                                    backgroundColor: 'var(--bg-secondary)',
                                    padding: '1rem',
                                    borderRadius: '0.5rem',
                                    fontFamily: 'Jetbrains Mono, monospace',
                                    fontSize: '0.85rem'
                                }}>
                                    {Object.entries(registers).map(([reg, val]) => val && (
                                        <div key={reg} style={{display: 'flex', justifyContent: 'space-between'}}>
                                            <span style={{color: 'var(--brand-primary)', fontWeight: '600'}}>{reg.toUpperCase()}:</span>
                                            <span style={{color: 'var(--text-secondary)'}}>{val}</span>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* Loaded Modules */}
                        {loadedModules && loadedModules.length > 0 && (
                            <div style={{marginTop: '1.5rem'}}>
                                <h3>Loaded Modules ({loadedModules.length})</h3>
                                <div style={{
                                    maxHeight: '200px',
                                    overflowY: 'auto',
                                    backgroundColor: 'var(--bg-secondary)',
                                    padding: '0.75rem',
                                    borderRadius: '0.5rem',
                                    fontSize: '0.85rem'
                                }}>
                                    {loadedModules.map((mod, i) => (
                                        <div key={i} style={{
                                            display: 'flex',
                                            flexWrap: 'wrap',
                                            alignItems: 'center',
                                            gap: '0.5rem',
                                            padding: '0.25rem 0',
                                            borderBottom: i < loadedModules.length - 1 ? '1px solid var(--border-primary)' : 'none'
                                        }}>
                                            {mod.isCulprit && (
                                                <span style={{
                                                    backgroundColor: 'var(--status-error)',
                                                    color: 'var(--on-status-error)',
                                                    padding: '0.1rem 0.4rem',
                                                    borderRadius: '0.2rem',
                                                    fontSize: '0.7rem',
                                                    fontWeight: '600'
                                                }}>CRASH</span>
                                            )}
                                            <span style={{
                                                fontFamily: 'Jetbrains Mono, monospace',
                                                color: mod.isCulprit ? 'var(--status-error)' : 'var(--text-primary)',
                                                fontWeight: mod.isCulprit ? '600' : '400',
                                                ...BREAK_ANYWHERE
                                            }}>{mod.name}</span>
                                            {mod.base && (
                                                <span style={{color: 'var(--text-tertiary)', fontSize: '0.75rem', ...BREAK_ANYWHERE}}>{mod.base}</span>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* Call Stack from WinDBG */}
                        {callStack && callStack.length > 0 && (
                            <div style={{marginTop: '1.5rem'}}>
                                <h3>
                                    <button
                                        type="button"
                                        onClick={() => setShowCallStack(!showCallStack)}
                                        style={SECTION_TOGGLE_STYLE}
                                        aria-expanded={showCallStack}
                                        aria-controls={`call-stack-${dumpFile.id}`}
                                    >
                                        <span style={{display: 'inline-flex', fontSize: '0.7em', color: 'var(--text-tertiary)', transition: 'transform 0.2s', transform: showCallStack ? 'rotate(90deg)' : 'rotate(0deg)'}}>&#9654;</span>
                                        Call Stack ({callStack.length} frames)
                                    </button>
                                </h3>
                                {showCallStack && (
                                    <div id={`call-stack-${dumpFile.id}`} style={{
                                        marginTop: '0.75rem',
                                        backgroundColor: 'var(--bg-secondary)',
                                        padding: '0.75rem',
                                        borderRadius: '0.5rem',
                                        fontSize: '0.8rem',
                                        fontFamily: 'Jetbrains Mono, monospace',
                                        overflowX: 'auto'
                                    }}>
                                        {callStack.map((frame, i) => (
                                            <div key={i} style={{
                                                padding: '0.25rem 0',
                                                borderBottom: i < callStack.length - 1 ? '1px solid var(--border-primary)' : 'none',
                                                display: 'flex',
                                                flexWrap: 'wrap',
                                                gap: '0 0.75rem',
                                                alignItems: 'baseline'
                                            }}>
                                                <span style={{
                                                    color: 'var(--text-tertiary)',
                                                    minWidth: '1.5rem',
                                                    textAlign: 'right'
                                                }}>{i}</span>
                                                <span style={{color: 'var(--text-tertiary)', fontSize: '0.75rem', ...BREAK_ANYWHERE}}>{frame.address}</span>
                                                <span style={BREAK_ANYWHERE}>
                                                    <span style={{color: 'var(--brand-primary)'}}>{frame.module}</span>
                                                    {frame.function && (
                                                        <>
                                                            <span style={{color: 'var(--text-tertiary)'}}>!</span>
                                                            <span style={{color: 'var(--text-primary)'}}>{frame.function}</span>
                                                        </>
                                                    )}
                                                    {frame.offset && (
                                                        <span style={{color: 'var(--text-tertiary)'}}>+{frame.offset}</span>
                                                    )}
                                                </span>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Raw WinDBG Output */}
                        {rawWinDbgOutput && (
                            <div style={{marginTop: '1.5rem'}}>
                                <h3>
                                    <button
                                        type="button"
                                        onClick={() => setShowRawOutput(!showRawOutput)}
                                        style={SECTION_TOGGLE_STYLE}
                                        aria-expanded={showRawOutput}
                                        aria-controls={`raw-windbg-${dumpFile.id}`}
                                    >
                                        <span style={{display: 'inline-flex', fontSize: '0.7em', color: 'var(--text-tertiary)', transition: 'transform 0.2s', transform: showRawOutput ? 'rotate(90deg)' : 'rotate(0deg)'}}>&#9654;</span>
                                        Raw WinDBG Output (!analyze -v)
                                    </button>
                                </h3>
                                {showRawOutput && (
                                    <div id={`raw-windbg-${dumpFile.id}`} style={{
                                        marginTop: '0.75rem',
                                        backgroundColor: 'var(--bg-primary)',
                                        border: '1px solid var(--border-primary)',
                                        borderRadius: '0.5rem',
                                        overflow: 'hidden'
                                    }}>
                                        <div style={{
                                            display: 'flex',
                                            justifyContent: 'space-between',
                                            alignItems: 'center',
                                            padding: '0.5rem 0.75rem',
                                            backgroundColor: 'var(--bg-secondary)',
                                            borderBottom: '1px solid var(--border-primary)'
                                        }}>
                                            <span style={{fontSize: '0.75rem', color: 'var(--text-tertiary)'}}>
                                                {rawWinDbgOutput.length.toLocaleString()} characters
                                            </span>
                                            <button
                                                onClick={() => { navigator.clipboard?.writeText(rawWinDbgOutput).catch(() => {}); }}
                                                style={{
                                                    display: 'flex',
                                                    alignItems: 'center',
                                                    gap: '0.35rem',
                                                    background: 'none',
                                                    border: 'none',
                                                    cursor: 'pointer',
                                                    color: 'var(--text-secondary)',
                                                    fontSize: '0.75rem',
                                                    padding: '0.25rem 0.5rem'
                                                }}
                                                title="Copy raw output"
                                            >
                                                <ClipboardIcon />
                                                Copy
                                            </button>
                                        </div>
                                        <pre style={{
                                            margin: 0,
                                            padding: '0.75rem',
                                            fontSize: '0.75rem',
                                            fontFamily: 'Jetbrains Mono, monospace',
                                            whiteSpace: 'pre-wrap',
                                            wordBreak: 'break-all',
                                            maxHeight: '400px',
                                            overflowY: 'auto',
                                            color: 'var(--text-secondary)'
                                        }}>
                                            {rawWinDbgOutput}
                                        </pre>
                                    </div>
                                )}
                            </div>
                        )}

                        <div style={{marginTop: '1rem', padding: '0.75rem', backgroundColor: 'var(--bg-secondary)', borderRadius: '0.5rem'}}>
                            <p style={{fontSize: '0.875rem', color: 'var(--text-secondary)'}}>
                                * You can verify this AI analysis with <a href="https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/getting-started-with-windbg" target="_blank" rel="noopener noreferrer" style={{color: 'var(--brand-primary)'}}>Microsoft WinDbg</a>
                            </p>
                        </div>
                    </div>
                );
            default: // PENDING
                return <div style={{padding: '1.5rem', color: 'var(--text-tertiary)'}}>Pending analysis...</div>;
        }
    };

    return (
        <div className="card analysis-result fade-in" style={style}>
            <div className="result-header">
                <div className="result-header-main">
                    <FileTypeIcon />
                    <span className="result-filename">{displayName}</span>
                    <span style={{fontSize: '0.75rem', color: 'var(--text-tertiary)'}}>({formatFileSize(dumpFile.file.size)})</span>
                    {getStatusBadge()}
                    {/* Show "Previously Analyzed" after analysis completes from cache */}
                    {dumpFile.cached && dumpFile.status === FileStatus.ANALYZED && (
                        <div
                            className="result-status"
                            style={{
                                backgroundColor: 'var(--bg-tertiary)',
                                color: 'var(--text-secondary)',
                                border: '1px solid var(--border-primary)'
                            }}
                            title="This file was previously analyzed. Results loaded from cache."
                        >
                            Previously Analyzed
                        </div>
                    )}
                    {/* Show "Cached" before analysis starts if detected in pre-check */}
                    {dumpFile.knownCached && dumpFile.status === FileStatus.PENDING && (
                        <div
                            className="result-status"
                            style={{
                                backgroundColor: 'var(--status-success-bg)',
                                color: 'var(--status-success)',
                                border: '1px solid var(--status-success)'
                            }}
                            title="This file was previously analyzed. Analysis will load instantly from cache."
                        >
                            Cached
                        </div>
                    )}
                </div>
                {onRemove && (
                    <button
                        type="button"
                        onClick={onRemove}
                        className="result-remove"
                        aria-label={`Remove report for ${displayName}`}
                        title="Remove this result"
                    >
                        <CloseIcon />
                    </button>
                )}
                <button onClick={() => setIsExpanded(!isExpanded)} className="result-toggle" aria-expanded={isExpanded} aria-controls={`report-content-${dumpFile.id}`} aria-label={`${isExpanded ? 'Collapse' : 'Expand'} report for ${dumpFile.file.name}`}>
                    {isExpanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
                </button>
            </div>
            {/* Collapse only clips the content (grid-rows transition), so mark it
                inert to drop it from the tab order and accessibility tree. */}
            <div id={`report-content-${dumpFile.id}`} className={`expandable-content ${isExpanded ? 'expanded' : ''}`} inert={!isExpanded} aria-hidden={isExpanded ? undefined : true}>
              <div className="content-inner" style={{borderTop: `1px solid ${isExpanded ? 'var(--border-primary)' : 'transparent'}`, transition: 'border-color 0.4s ease-in-out'}}>
                {renderContent()}
              </div>
            </div>
        </div>
    );
};

export default AnalysisReportCard;
