'use client';

import { StudioLoader } from '@/components/StudioLoader';

/**
 * Persistent studio shell. Deep-link pages under this group are path markers
 * only — mounting StudioLoader here keeps React state across org/workspace/
 * env URL changes so the UI does not remount and flicker.
 */
export default function StudioLayout({
  children
}: {
  children: React.ReactNode;
}) {
  return (
    <>
      <StudioLoader />
      {children}
    </>
  );
}
