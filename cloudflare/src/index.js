/*
 * Copyright 2022 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { error, Router, withCookies } from 'itty-router';
import { analyticsApi, searchMetricsApi } from './api/analytics';
import { auditGetExportCsv, auditGetSummary, auditPostEvent } from './api/audit';
import { notificationsApi } from './api/notifications';
import { authRouter, LEGACY_LOGIN_PAGE, LOGIN_PAGE, withAuthentication } from './auth';
import { originCoa, originCoaImage } from './origin/coa';
import { originDynamicMedia } from './origin/dm';
import { originHelix, withPublicMediaAccess } from './origin/helix';
import { isUserExcluded, parsePageExclusions } from './origin/page-access';
import { handleScheduledTokenRefresh } from './scheduled/token-refresh';
import { apiUser } from './user';
import { cors } from './util/itty';
import { companyBasePath } from './config';

// Shared CORS origins
const allowedOrigins = [
  'https://frescopamedia.com',
  'https://preview.frescopamedia.com',
  /https:\/\/.*\.dev\.frescopamedia\.com$/,
  /http:\/\/localhost:.*/,
];

const BLOCKED_TLS = ['TLSv1', 'TLSv1.1'];

/** Block requests using outdated TLS versions (1.0, 1.1). */
function withTlsCheck(request) {
  const { hostname } = new URL(request.url);
  if (hostname === 'localhost') return undefined;

  const tlsVersion = request.cf?.tlsVersion;
  if (BLOCKED_TLS.includes(tlsVersion)) {
    return new Response('Please use newer TLS version', { status: 403 });
  }
  return undefined;
}

/**
 * Switch the Helix/EDS origin suffix (aem.live vs aem.page) based on the
 * request hostname, and store it on request.helixOrigin (do not mutate env,
 * which is shared across requests). A single branch worker serves both:
 *   <branch>.dev.frescopamedia.com       → aem.page (preview)
 *   <branch>-live.dev.frescopamedia.com  → aem.live
 */
function withPreviewOrigin(request, env) {
  const { hostname } = new URL(request.url);

  // Local dev: use HELIX_ORIGIN as-is
  if (hostname === 'localhost') return;

  // Production preview: preview.frescopamedia.com → aem.page
  if (hostname === 'preview.frescopamedia.com') {
    request.helixOrigin = env.HELIX_ORIGIN.replace('.aem.live', '.aem.page');
    console.info(`Preview hostname detected: ${hostname}, using Helix origin: ${request.helixOrigin}`);
    return;
  }

  // Branch subdomains: <name>.dev.frescopamedia.com
  const match = hostname.match(/^([^.]+)\.dev\.frescopamedia\.com$/);
  if (!match) return;

  if (match[1].endsWith('-live')) {
    request.helixOrigin = env.HELIX_ORIGIN.replace('.aem.page', '.aem.live');
  } else {
    request.helixOrigin = env.HELIX_ORIGIN.replace('.aem.live', '.aem.page');
  }
}

const { preflight, corsify } = cors({
  origin: allowedOrigins,
  allowMethods: ['GET', 'POST', 'DELETE', 'PUT'],
  credentials: true,
  maxAge: 600,
});

// Content base path for this deploy: '' at the repo root (production), or '/<companyKey>'
// for a foldered company demo. Drives the root redirect and (via auth.js) LOGIN_PAGE — all
// from the single config.DEMO_BASE_PATH value.
const BASE = companyBasePath();

// The 404 page is a SHARED repo-root static file (./404.html), served like /favicon.ico —
// it is NOT copied per-company (Step 3's DA copy allowlist is en/config/login only).
// Redirect to the un-prefixed root /404.html: a company-prefixed /<company>/404.html does
// not exist for a foldered demo, so it 404s and re-triggers this handler -> an infinite
// redirect loop (shipped live on a demo; see rebrand-portal skill). Never prefix BASE here.
function redirectTo404(request) {
  const url = new URL(request.url);
  return Response.redirect(`${url.origin}/404.html`, 302);
}

const router = Router({
  before: [withTlsCheck, preflight, withPreviewOrigin],
  finally: [corsify],
  catch: (err) => {
    console.error('error', err);
    throw err;
  },
});

router
  // parse cookies (middleware)
  .all('*', (request) => {
    withCookies(request);
    for (const key in request.cookies) {
      request.cookies[key] = decodeURIComponent(request.cookies[key]);
    }
  })

  // login and logout flows (must come first)
  .all('*', authRouter.fetch)

  // redirect bare root to the default locale home (search-first portal)
  .get('/', (request) => Response.redirect(`${new URL(request.url).origin}${BASE}/en/`, 302))

  // foldered demo: bare company root (/<company> and /<company>/) -> its locale home.
  // Inert when BASE='' (repo root): the sentinel paths never match a real request.
  .get(BASE || '/__no_company_base__', (request) => Response.redirect(`${new URL(request.url).origin}${BASE}/en/`, 302))
  .get(BASE ? `${BASE}/` : '/__no_company_base_slash__', (request) => Response.redirect(`${new URL(request.url).origin}${BASE}/en/`, 302))

  // Foldered demo: root-locale paths (/en/*, /ja/*) belong inside the company folder.
  // Any stray link that dropped the /<company> prefix — a 404 "go home", a bare /en/ card
  // link, a cart "go to homepage", the MS logout redirect — lands here and is bounced back
  // in-folder so navigation never falls out of /<company>. Inert when BASE='' (repo root):
  // the sentinel paths never match a real request.
  .get(BASE ? '/en/*' : '/__no_root_en_redirect__', (request) => {
    const url = new URL(request.url);
    return Response.redirect(`${url.origin}${BASE}${url.pathname}${url.search}`, 302);
  })
  .get(BASE ? '/ja/*' : '/__no_root_ja_redirect__', (request) => {
    const url = new URL(request.url);
    return Response.redirect(`${url.origin}${BASE}${url.pathname}${url.search}`, 302);
  })

  // former login page location: permanent redirect to the new one, keeping the ?url= param
  .get(LEGACY_LOGIN_PAGE, (request) => {
    const url = new URL(request.url);
    return Response.redirect(`${url.origin}${LOGIN_PAGE}${url.search}`, 301);
  })

  // EDS serves media files under ANY path ending in /media_..., ignoring the path prefix, so
  // they must never reach the public routes below: authentication is required for them,
  // except for media referenced by public pages
  .get('*/media_*', withPublicMediaAccess)

  // login page (authored in DA) and public static assets
  .get(LOGIN_PAGE, originHelix)
  .get(`${LOGIN_PAGE}.plain.html`, originHelix)
  .get('/tools/*', originHelix)
  .get('/scripts/*', originHelix)
  .get('/styles/*', originHelix)
  .get('/blocks/*', originHelix)
  .get('/fonts/*', originHelix)
  .get('/icons/*', originHelix)
  .get('/favicon.ico', originHelix)
  .get('/robots.txt', originHelix)

  // from here on authentication required (middleware)
  .all('*', withAuthentication)

  // restrict config/access paths to users with 'admin' permission
  .all(`${BASE}/config/access/*`, (request) => {
    if (!request.user?.roles?.includes('admin')) {
      return new Response('Forbidden', { status: 403 });
    }
  })

  // user info
  .get('/api/user', apiUser)

  // dynamic media (asset proxy, search, metadata)
  .all('/api/adobe/assets/*', originDynamicMedia)

  // Content Optimization Agent (AI image renditions)
  .post('/api/adobe/coa/generate', originCoa)
  .get('/api/adobe/coa/image', originCoaImage)

  // Notifications API
  .all('/api/messages/*', notificationsApi)
  .all('/api/messages', notificationsApi)

  // Analytics API (D1 search metrics only)
  .get('/api/analytics/search-metrics', searchMetricsApi)
  .get('/api/analytics/test', analyticsApi)

  // Asset activity audit API (D1)
  .post('/api/audit/event', auditPostEvent)
  .get('/api/audit/summary', auditGetSummary)
  .get('/api/audit/export.csv', auditGetExportCsv)

  // catch-all for unknown API routes
  .all('/api/*', () => error(404))

  // all other routes: serve from Helix with page-level access control
  .all('*', async (request, env) => {
    const response = await originHelix(request, env);

    if (response.status === 404) {
      return redirectTo404(request);
    }

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('text/html') || !request.user) {
      return response;
    }

    if (request.user.roles?.includes('admin')) {
      return response;
    }

    const html = await response.clone().text();
    const exclusions = parsePageExclusions(html);
    if (isUserExcluded(request.user, exclusions)) {
      console.warn(
        `[PageAccess] Denied ${request.user.email} from ${new URL(request.url).pathname} (user roles: ${request.user.roles}, excluded: ${JSON.stringify(exclusions)})`,
      );
      return redirectTo404(request);
    }

    return response;
  });

export default {
  ...router,
  async scheduled(controller, env, ctx) {
    switch (controller.cron) {
      case '0 0 1 * *':
        console.info('[Cron] Monthly token refresh triggered');
        await handleScheduledTokenRefresh(env, ctx);
        break;

      default:
        console.warn(`[Cron] Unknown cron schedule: ${controller.cron}`);
    }
  },
};
