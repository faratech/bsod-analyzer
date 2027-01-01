import { useState, useCallback, useRef, useEffect } from 'react';

interface UseErrorReturn {
  error: string | null;
  setError: (error: string | null) => void;
  clearError: () => void;
  setErrorWithTimeout: (error: string, timeout?: number) => void;
}

export function useError(initialError: string | null = null): UseErrorReturn {
  const [error, setErrorState] = useState<string | null>(initialError);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearPendingTimeout = useCallback(() => {
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const setError = useCallback((nextError: string | null) => {
    clearPendingTimeout();
    setErrorState(nextError);
  }, [clearPendingTimeout]);

  const clearError = useCallback(() => {
    clearPendingTimeout();
    setErrorState(null);
  }, [clearPendingTimeout]);

  const setErrorWithTimeout = useCallback((nextError: string, timeout = 5000) => {
    clearPendingTimeout();
    setErrorState(nextError);
    timeoutRef.current = setTimeout(() => {
      timeoutRef.current = null;
      setErrorState(null);
    }, timeout);
  }, [clearPendingTimeout]);

  useEffect(() => {
    return () => {
      clearPendingTimeout();
    };
  }, [clearPendingTimeout]);

  return {
    error,
    setError,
    clearError,
    setErrorWithTimeout
  };
}