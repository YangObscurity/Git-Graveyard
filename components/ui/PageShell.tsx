import React from "react";

export interface PageShellProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode;
  className?: string;
}

/**
 * Shared 1280px page container aligned with CryptNav and the a11y bar so
 * logo, page titles, and content share one left edge across the app.
 */
export function PageShell({
  children,
  className = "",
  ...rest
}: PageShellProps) {
  return (
    <div
      className={`mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8 ${className}`.trim()}
      {...rest}
    >
      {children}
    </div>
  );
}

export default PageShell;
