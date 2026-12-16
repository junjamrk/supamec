import React, { useState } from 'react';

export interface TwinAvatarProps {
  readonly avatarUrl: string;
  readonly invertNegative?: boolean;
  readonly size?: 'sm' | 'md';
  readonly className?: string;
}

export const TwinAvatar: React.FC<TwinAvatarProps> = ({
  avatarUrl,
  invertNegative = true,
  size = 'sm',
  className = '',
}) => {
  const [failed, setFailed] = useState(false);
  const dimClass = size === 'md' ? 'w-6 h-6' : 'w-5 h-5';

  if (failed || !avatarUrl) {
    return (
      <span
        className={`${dimClass} shrink-0 rounded-full overflow-hidden bg-paper-pill dark:bg-slate-pill inline-flex items-center justify-center ring-1 ring-hairline-light dark:ring-white/15 ${className}`}
      >
        <img src="/supamec.png" alt="SupaMec" className="w-full h-full object-cover" />
      </span>
    );
  }

  return (
    <span
      className={`${dimClass} shrink-0 rounded-full overflow-hidden bg-ink-strong dark:bg-chalk-ink inline-flex items-center justify-center ring-1 ring-hairline-light dark:ring-white/15 ${className}`}
    >
      <img
        src={avatarUrl}
        alt=""
        onError={() => setFailed(true)}
        className={`w-full h-full object-cover ${invertNegative ? 'twin-avatar-negative' : ''}`}
      />
    </span>
  );
};

export default TwinAvatar;
