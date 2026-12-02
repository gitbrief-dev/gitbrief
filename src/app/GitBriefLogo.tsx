export function GitBriefLogo({ className = "h-5 w-5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" fill="none" className={className} aria-hidden="true">
      <defs>
        <linearGradient
          id="gb-diamond"
          x1="10"
          y1="8"
          x2="54"
          y2="56"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#38bdf8" />
          <stop offset="50%" stopColor="#2dd4bf" />
          <stop offset="100%" stopColor="#3b82f6" />
        </linearGradient>
      </defs>
      <rect
        x="15"
        y="15"
        width="34"
        height="34"
        rx="6"
        transform="rotate(45 32 32)"
        fill="#0c1320"
        stroke="url(#gb-diamond)"
        strokeWidth="3.5"
      />
      <path d="M27 21V43" stroke="#38bdf8" strokeWidth="3" strokeLinecap="round" />
      <path d="M27 38C27 32 38 32 38 26" stroke="#2dd4bf" strokeWidth="3" strokeLinecap="round" />
      <circle cx="27" cy="21" r="3.5" fill="#0f172a" stroke="#38bdf8" strokeWidth="2.2" />
      <circle cx="38" cy="26" r="3.3" fill="#0f172a" stroke="#2dd4bf" strokeWidth="2.2" />
      <circle cx="27" cy="43" r="3.5" fill="#0f172a" stroke="#3b82f6" strokeWidth="2.2" />
    </svg>
  );
}
