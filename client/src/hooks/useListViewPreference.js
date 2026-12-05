import { useState, useEffect, useCallback } from 'react';

const STORAGE_KEY = 'app_list_view'; // 'table' | 'card'
const COMPACT_STORAGE_KEY = `${STORAGE_KEY}_compact`;
const COMPACT_VIEWPORT = '(max-width: 1024px)';

const isCompactViewport = () =>
  typeof window !== 'undefined' && window.matchMedia(COMPACT_VIEWPORT).matches;

const readStoredView = (key, fallback) => {
  try {
    const stored = localStorage.getItem(key);
    if (stored === 'table' || stored === 'card') return stored;
  } catch (e) {}
  return fallback;
};

/**
 * Persisted list view preference with a separate, card-first default for phone and tablet.
 * @returns {['table'|'card', (v: 'table'|'card') => void]}
 */
export function useListViewPreference() {
  const [isCompact, setIsCompact] = useState(isCompactViewport);
  const [view, setViewState] = useState(() => {
    const compact = isCompactViewport();
    return readStoredView(
      compact ? COMPACT_STORAGE_KEY : STORAGE_KEY,
      compact ? 'card' : 'table'
    );
  });

  useEffect(() => {
    const mediaQuery = window.matchMedia(COMPACT_VIEWPORT);
    const syncView = (event) => {
      const compact = event.matches;
      setIsCompact(compact);
      setViewState(readStoredView(
        compact ? COMPACT_STORAGE_KEY : STORAGE_KEY,
        compact ? 'card' : 'table'
      ));
    };

    mediaQuery.addEventListener('change', syncView);
    return () => mediaQuery.removeEventListener('change', syncView);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(isCompact ? COMPACT_STORAGE_KEY : STORAGE_KEY, view);
    } catch (e) {}
  }, [isCompact, view]);

  const setView = useCallback((v) => {
    setViewState((prev) => (v === 'card' || v === 'table' ? v : prev));
  }, []);

  return [view, setView];
}
