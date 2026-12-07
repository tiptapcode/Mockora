'use client';

import type { ReactNode } from 'react';
import { ConfirmProvider } from './ConfirmDialog';
import { PromptProvider } from './PromptDialog';
import { ToastProvider } from './Toast';

/** App-wide UX feedback: toasts, prompts, and destructive confirms */
export function FeedbackProviders({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <PromptProvider>
        <ConfirmProvider>{children}</ConfirmProvider>
      </PromptProvider>
    </ToastProvider>
  );
}
