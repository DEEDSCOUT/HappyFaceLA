// @ts-check
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

import tailwindcss from '@tailwindcss/vite';

// The dedicated draft branch can show an inert visual build without changing
// shared Cloudflare bindings. No Pages Function receives this build-time setting.
if (process.env.CF_PAGES === '1' &&
    ['event-platform/phase2c-planner-v2','event-platform/phase2c-asset-continuity'].includes(process.env.CF_PAGES_BRANCH ?? '') &&
    process.env.HFLA_INTAKE_V2_ENABLED === undefined) {
  if (process.env.HFLA_CPF_PRODUCTION_GOOGLE || process.env.HFLA_CPF_PREVIEW_ORIGIN)
    throw new Error('A visual preview cannot have a measurement destination');
  process.env.HFLA_INTAKE_V2_ENABLED = 'true';
  process.env.HFLA_VISUAL_PREVIEW = '1';
}

// https://astro.build/config
export default defineConfig({
  site: 'https://happyfacesla.com',
  trailingSlash: 'always',
  integrations: [
    sitemap({
      // Exclude all noindex pages from sitemap
      filter: (page) => {
        const excludedPaths = [
          '/share-your-experience/',
          '/corporate-event-face-painting-los-angeles/',
          '/school-festival-face-painting-los-angeles/',
          '/service-areas/',
          // /booking-confirmed/ is a noindex post-payment utility page.
          '/booking-confirmed',
          '/booking-confirmed/'
        ];
        return !excludedPaths.some((p) => page.includes(p));
      }
    })
  ],
  vite: {
    // The selected graph controls HTML and execution. build-paired.mjs also
    // retains the other graph's static files for in-flight browser requests.
    resolve: {
      alias: process.env.HFLA_INTAKE_V2_ENABLED === 'true' ? [{
        find: /^\.\.\/(?:components\/)?intake\/StageA\.astro$/,
        replacement: fileURLToPath(new URL('./src/components/intake/PlannerV2.astro', import.meta.url))
      }] : []
    },
    plugins: [tailwindcss()]
  }
});
