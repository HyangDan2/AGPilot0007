import { beforeEach, describe, expect, it } from 'vitest';
import {
  CULLING_STORAGE_KEY,
  DEFAULT_CULLING_FILTER,
  DEFAULT_CULLING_META,
  type PhotoCullingMeta,
  filterWorkspaceEntries,
  useCullingStore,
} from '../src/stores/cullingStore';

describe('cullingStore', () => {
  beforeEach(() => {
    localStorage.removeItem(CULLING_STORAGE_KEY);
    useCullingStore.setState({
      metaByPhoto: {},
      filter: { ...DEFAULT_CULLING_FILTER },
    });
  });

  it('returns default metadata for unrated photos', () => {
    expect(useCullingStore.getState().getMeta('unknown-photo')).toEqual(DEFAULT_CULLING_META);
  });

  it('clamps star ratings to integer values in 0..5', () => {
    const store = useCullingStore.getState();

    store.setRating('p1', 3);
    expect(useCullingStore.getState().getMeta('p1').rating).toBe(3);

    store.setRating('p1', -4);
    expect(useCullingStore.getState().getMeta('p1').rating).toBe(0);

    store.setRating('p1', 99);
    expect(useCullingStore.getState().getMeta('p1').rating).toBe(5);

    store.setRating('p1', 2.6);
    expect(useCullingStore.getState().getMeta('p1').rating).toBe(3);

    store.setRating('p1', Number.NaN);
    expect(useCullingStore.getState().getMeta('p1').rating).toBe(0);
  });

  it('updates flag and color label independently and persists to localStorage', () => {
    const store = useCullingStore.getState();

    store.setRating('p1', 4);
    store.setFlag('p1', 'pick');
    store.setColorLabel('p1', 'green');

    const meta = useCullingStore.getState().getMeta('p1');
    expect(meta).toEqual({ rating: 4, flag: 'pick', colorLabel: 'green' });

    const persisted = JSON.parse(localStorage.getItem(CULLING_STORAGE_KEY) ?? '{}');
    expect(persisted.p1).toEqual({ rating: 4, flag: 'pick', colorLabel: 'green' });

    store.setFlag('p1', 'reject');
    store.setColorLabel('p1', 'red');
    expect(useCullingStore.getState().getMeta('p1')).toEqual({
      rating: 4,
      flag: 'reject',
      colorLabel: 'red',
    });
  });

  it('updates and resets filter state cleanly', () => {
    const store = useCullingStore.getState();

    store.setFilter({
      minRating: 4,
      flag: 'pick',
      colorLabel: 'blue',
      query: 'sunset',
    });

    expect(useCullingStore.getState().filter).toEqual({
      minRating: 4,
      flag: 'pick',
      colorLabel: 'blue',
      query: 'sunset',
    });

    store.resetFilter();
    expect(useCullingStore.getState().filter).toEqual(DEFAULT_CULLING_FILTER);
  });

  it('filters workspace entries by minRating, flag, colorLabel, query, and combinations', () => {
    const entries = [
      { id: '1', name: 'DSC_0001_Sunset.jpg' },
      { id: '2', name: 'DSC_0002_Portrait.jpg' },
      { id: '3', name: 'DSC_0003_Sunset_Beach.png' },
      { id: '4', name: 'DSC_0004_Street.webp' },
      { id: '5', name: 'DSC_0005_Unrated.jpg' },
    ];

    const metaByPhoto: Record<string, PhotoCullingMeta> = {
      '1': { rating: 5, flag: 'pick', colorLabel: 'red' },
      '2': { rating: 3, flag: 'pick', colorLabel: 'blue' },
      '3': { rating: 4, flag: 'reject', colorLabel: 'red' },
      '4': { rating: 2, flag: 'none', colorLabel: 'green' },
    };

    // Default filter returns all entries
    expect(
      filterWorkspaceEntries(entries, metaByPhoto, DEFAULT_CULLING_FILTER).map((e) => e.id)
    ).toEqual(['1', '2', '3', '4', '5']);

    // minRating filter
    expect(
      filterWorkspaceEntries(entries, metaByPhoto, {
        ...DEFAULT_CULLING_FILTER,
        minRating: 4,
      }).map((e) => e.id)
    ).toEqual(['1', '3']);

    // Flag: pick
    expect(
      filterWorkspaceEntries(entries, metaByPhoto, {
        ...DEFAULT_CULLING_FILTER,
        flag: 'pick',
      }).map((e) => e.id)
    ).toEqual(['1', '2']);

    // Flag: reject
    expect(
      filterWorkspaceEntries(entries, metaByPhoto, {
        ...DEFAULT_CULLING_FILTER,
        flag: 'reject',
      }).map((e) => e.id)
    ).toEqual(['3']);

    // Color label filter
    expect(
      filterWorkspaceEntries(entries, metaByPhoto, {
        ...DEFAULT_CULLING_FILTER,
        colorLabel: 'red',
      }).map((e) => e.id)
    ).toEqual(['1', '3']);

    // Case-insensitive filename query
    expect(
      filterWorkspaceEntries(entries, metaByPhoto, {
        ...DEFAULT_CULLING_FILTER,
        query: '  sunset ',
      }).map((e) => e.id)
    ).toEqual(['1', '3']);

    // Combined filter: minRating + pick + colorLabel + query
    expect(
      filterWorkspaceEntries(entries, metaByPhoto, {
        minRating: 4,
        flag: 'pick',
        colorLabel: 'red',
        query: 'sunset',
      }).map((e) => e.id)
    ).toEqual(['1']);
  });
});
