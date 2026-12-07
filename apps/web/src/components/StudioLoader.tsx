'use client';

import dynamic from 'next/dynamic';
import { Suspense } from 'react';
import { FeedbackProviders } from './feedback/FeedbackProviders';
import { StudioSkeleton } from './StudioSkeleton';
import { ThemeProvider } from './ThemeProvider';

const fallback = <StudioSkeleton tag="loading studio…" message="Preparing the mock studio…" />;

const StudioApp = dynamic(
  () => import('./StudioApp').then((m) => ({ default: m.StudioApp })),
  {
    ssr: false,
    loading: () => fallback
  }
);

/** Lazy-load the studio island with toast + confirm feedback providers. */
export function StudioLoader() {
  return (
    <ThemeProvider>
      <FeedbackProviders>
        <Suspense fallback={fallback}>
          <StudioApp />
        </Suspense>
      </FeedbackProviders>
    </ThemeProvider>
  );
}
