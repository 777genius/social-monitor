/** Reject absent or ambiguous provider identity before any cursor lookup or write. */
export const requireSourceCursorProvider = (value: unknown): string => {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new Error('Source cursor requires a provider identity');
  }
  return value;
};
