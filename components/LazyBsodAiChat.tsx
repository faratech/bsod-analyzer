import React, { useCallback, useEffect, useRef, useState } from 'react';
import { DumpFile } from '../types';
import { optionalImport } from '../utils/chunkReload';

type ChatProps = { files: DumpFile[]; onClose: () => void };

// The chat's code is fetched when the wand is pressed. A failed fetch must not
// reload the page (the reports would be gone), so it is reported here instead.
const LazyBsodAiChat: React.FC<ChatProps> = props => {
    const [Chat, setChat] = useState<React.FC<ChatProps> | null>(null);
    const [failed, setFailed] = useState(false);
    const alive = useRef(true);

    const load = useCallback(() => {
        setFailed(false);
        optionalImport(() => import('./BsodAiChat')).then(
            module => { if (alive.current) setChat(() => module.default); },
            () => { if (alive.current) setFailed(true); },
        );
    }, []);

    useEffect(() => {
        alive.current = true;
        load();
        return () => { alive.current = false; };
    }, [load]);

    // The page scrolled to the short placeholder; the chat itself is taller.
    useEffect(() => {
        if (!Chat) return;
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        document.getElementById('bsod-ai-chat')?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
    }, [Chat]);

    if (Chat) return <Chat {...props} />;
    return (
        <section id="bsod-ai-chat" className="ai-chat" aria-label="Ask BSOD AI" aria-busy={!failed}>
            <div role="status" style={{ padding: '1rem' }}>
                {failed ? 'BSOD AI could not be loaded. Your reports are still here.' : 'Opening BSOD AI…'}
            </div>
            {failed && (
                <div style={{ display: 'flex', gap: '0.5rem', padding: '0 1rem 1rem' }}>
                    <button type="button" className="btn btn-primary" onClick={load}>Try again</button>
                    <button type="button" className="btn btn-secondary" onClick={props.onClose}>Close</button>
                </div>
            )}
        </section>
    );
};

export default LazyBsodAiChat;
