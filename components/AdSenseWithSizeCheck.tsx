import React, { useEffect, useRef, useState } from 'react';
import { ADSENSE_CONFIG, getAdSlot } from '../config/adsense';
import { useOptionalAuth } from '../hooks/useAuth';

interface AdProps {
  className?: string;
  style?: React.CSSProperties;
  minWidth?: number;
}

// Hook to check if element has sufficient width using ResizeObserver
// (avoids forced reflows from reading offsetWidth synchronously)
const useElementWidth = (
  ref: React.RefObject<HTMLElement | null>,
  minWidth: number = 100,
  enabled: boolean = true
) => {
  const [hasWidth, setHasWidth] = useState(false);

  useEffect(() => {
    if (!enabled || !ref.current) {
      setHasWidth(false);
      return;
    }

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
        setHasWidth(width >= minWidth);
      }
    });

    resizeObserver.observe(ref.current);

    return () => {
      resizeObserver.disconnect();
    };
  }, [ref, minWidth, enabled]);

  return hasWidth;
};

// Enhanced Display Ad with size checking
// `fixed` places the unit manually at a size set in CSS (.ad-fixed-row: 320x100,
// 468x60 or 728x90 by width) instead of letting AdSense pick one, so a page
// that has to fit a screen is never resized by the creative that fills it.
export const DisplayAdSafe: React.FC<AdProps & { fixed?: boolean }> = ({
  className = '',
  style = {},
  minWidth = 200,
  fixed = false
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  // Premium Supporters are ad-free. Default (anon/loading) renders ads, matching
  // the prerendered markup; the ad is removed only after SSO resolves premium.
  const isPremium = useOptionalAuth()?.isPremium ?? false;
  const hasWidth = useElementWidth(containerRef, minWidth, !isPremium);
  const [adPushed, setAdPushed] = useState(false);

  useEffect(() => {
    if (isPremium) {
      setAdPushed(false);
      return;
    }
    if (!hasWidth || adPushed) return;

    let retryTimeout: ReturnType<typeof setTimeout> | null = null;
    try {
      (window.adsbygoogle = window.adsbygoogle || []).push({});
      setAdPushed(true);
    } catch (err) {
      // Retry once after delay for "No slot size" errors
      if (err instanceof Error && err.message.includes('No slot size')) {
        retryTimeout = setTimeout(() => {
          retryTimeout = null;
          try {
            (window.adsbygoogle = window.adsbygoogle || []).push({});
            setAdPushed(true);
          } catch (_) {
            // Ad failed to load, silently ignore
          }
        }, 2000);
      }
    }

    return () => {
      if (retryTimeout !== null) {
        clearTimeout(retryTimeout);
      }
    };
  }, [hasWidth, adPushed, isPremium]);

  if (isPremium) return null;

  return (
    <div ref={containerRef} className={`ad-container ${fixed ? 'ad-fixed-row ' : ''}${className}`} style={fixed ? style : { minHeight: '90px', ...style }}>
      {hasWidth && (
        <ins
          className="adsbygoogle"
          style={fixed ? undefined : { display: 'block', minHeight: '90px' }}
          data-ad-client={ADSENSE_CONFIG.client}
          data-ad-slot={getAdSlot('headerDisplay')}
          data-ad-format={fixed ? undefined : 'auto'}
          data-full-width-responsive={fixed ? undefined : 'true'}
        />
      )}
    </div>
  );
};

// Enhanced ad component with all safety checks
export const SafeAd: React.FC<{
  type: 'display' | 'infeed' | 'inarticle' | 'multiplex';
  className?: string;
  style?: React.CSSProperties;
  minWidth?: number;
}> = ({ type, className = '', style = {}, minWidth = 200 }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  // Premium Supporters are ad-free (see DisplayAdSafe for the hydration rationale).
  const isPremium = useOptionalAuth()?.isPremium ?? false;
  const hasWidth = useElementWidth(containerRef, minWidth, !isPremium);
  const [isVisible, setIsVisible] = useState(false);
  const [adPushed, setAdPushed] = useState(false);

  // Check if element is visible in viewport; re-attach if isPremium flips true -> false
  useEffect(() => {
    if (isPremium || !containerRef.current) {
      setIsVisible(false);
      return;
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        setIsVisible(entry.isIntersecting);
      },
      { threshold: 0.1 }
    );

    observer.observe(containerRef.current);

    return () => observer.disconnect();
  }, [isPremium]);

  // Only push ad when visible and has width
  useEffect(() => {
    if (isPremium) {
      setAdPushed(false);
      return;
    }
    if (hasWidth && isVisible && !adPushed) {
      try {
        (window.adsbygoogle = window.adsbygoogle || []).push({});
        setAdPushed(true);
      } catch (_) {
        // Ad failed to load, silently ignore
      }
    }
  }, [hasWidth, isVisible, adPushed, type, isPremium]);
  
  const getAdProps = () => {
    switch (type) {
      case 'display':
        return {
          slot: getAdSlot('headerDisplay'),
          format: 'auto',
          responsive: 'true'
        };
      case 'infeed':
        return {
          slot: getAdSlot('inFeed'),
          format: 'fluid',
          layout: 'in-article'
        };
      case 'inarticle':
        return {
          slot: getAdSlot('inArticle'),
          format: 'fluid',
          layout: 'in-article'
        };
      case 'multiplex':
        return {
          slot: getAdSlot('multiplex'),
          format: 'autorelaxed'
        };
      default:
        return {
          slot: getAdSlot('headerDisplay'),
          format: 'auto',
          responsive: 'true'
        };
    }
  };
  
  const adProps = getAdProps();

  if (isPremium) return null;

  return (
    <div ref={containerRef} className={`ad-container ${className}`}>
      {hasWidth && isVisible ? (
        <ins
          className="adsbygoogle"
          style={{ display: 'block', minHeight: '90px', ...style }}
          data-ad-client={ADSENSE_CONFIG.client}
          data-ad-slot={adProps.slot}
          data-ad-format={adProps.format}
          data-ad-layout={adProps.layout}
          data-full-width-responsive={adProps.responsive}
        />
      ) : null}
    </div>
  );
};