import React from 'react';

function AppIcon({ icon: Icon, size = 18, strokeWidth = 1.8, className = '' }) {
  return (
    <Icon
      className={`app-icon ${className}`.trim()}
      size={size}
      strokeWidth={strokeWidth}
      aria-hidden="true"
      focusable="false"
    />
  );
}

export default AppIcon;
