import { redirect } from 'next/navigation';
import { studioRedirectTarget } from '@/lib/studio-path';

/**
 * OIDC callback redirects to /studio?session=… — land on the home studio.
 * U2: old ?tab=keys|tokens|audit links open the matching Settings section.
 */
export default async function StudioPage({
  searchParams
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  redirect(studioRedirectTarget(await searchParams));
}
