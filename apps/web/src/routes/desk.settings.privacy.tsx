import { createFileRoute } from '@tanstack/react-router';
import { PrivacySettings } from '../settings/privacy-page.tsx';

export const Route = createFileRoute('/desk/settings/privacy')({ component: PrivacySettings });
