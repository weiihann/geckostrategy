/** GeckoStrategy's mark: a gecko seen from above, tail curling right, in the one accent colour. */
export function Gecko({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" className="gecko">
      <g stroke="var(--accent)" strokeWidth="2.6" strokeLinecap="round">
        <path d="M12.4 11.2 6.2 7.4" />
        <path d="M6.2 7.4 2.8 5.4M6.2 7.4 2.6 8.2M6.2 7.4 4.4 10.4" strokeWidth="1.8" />
        <path d="M19.6 11.2 25.8 7.4" />
        <path d="M25.8 7.4 29.2 5.4M25.8 7.4 29.4 8.2M25.8 7.4 27.6 10.4" strokeWidth="1.8" />
        <path d="M12.6 19.4 6.4 23.2" />
        <path d="M6.4 23.2 2.6 21.6M6.4 23.2 2.4 24.4M6.4 23.2 4.4 26.8" strokeWidth="1.8" />
        <path d="M19.4 19.4 25.6 23.2" />
        <path d="M25.6 23.2 29.4 21.6M25.6 23.2 29.6 24.4M25.6 23.2 27.6 26.8" strokeWidth="1.8" />
      </g>
      <g fill="var(--accent)">
        <path d="M14.8 21c-.2 4.2 2.6 7.4 13 7.4-7.2.2-10.2-2.6-10.6-6.8z" />
        <ellipse cx="16" cy="15.5" rx="4.3" ry="6.2" />
        <path d="M16 2.6c3 0 5.3 2.1 5.3 4.6 0 2.6-2.3 4.3-5.3 4.3s-5.3-1.7-5.3-4.3c0-2.5 2.3-4.6 5.3-4.6z" />
      </g>
      <g fill="var(--canvas)">
        <circle cx="13.7" cy="6.3" r="1.1" />
        <circle cx="18.3" cy="6.3" r="1.1" />
      </g>
    </svg>
  );
}
