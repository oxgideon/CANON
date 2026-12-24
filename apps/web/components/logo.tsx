export function Symbol({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <path fill="currentColor" d="M58.833 24A28 28 0 1 0 58.833 40H45.856A16 16 0 1 1 45.856 24Z" />
      <rect fill="var(--violet)" x="26" y="26" width="12" height="12" />
    </svg>
  );
}

export function Logo() {
  return (
    <svg height={26} viewBox="0 0 312 64" role="img" aria-label="CANON">
      <path fill="currentColor" d="M58.833 24A28 28 0 1 0 58.833 40H45.856A16 16 0 1 1 45.856 24Z" />
      <rect fill="var(--violet)" x="26" y="26" width="12" height="12" />
      <path fill="none" stroke="currentColor" strokeWidth="6.2" strokeLinejoin="bevel" d="M117.2 21.4A16.9 16.9 0 1 0 117.2 42.6 M132 52L148 12.8L164 52M138.4 39H157.6 M180.1 52V15L206.9 49V12 M243 15.1a16.9 16.9 0 1 0 0.01 0Z M278.1 52V15L304.9 49V12" />
    </svg>
  );
}
