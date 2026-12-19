import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withPublicMediaAccess } from '../helix.js';

// foldered company demo: the login page is /frescopa/login, its ./media_... links resolve to /frescopa/media_...
vi.mock('../../auth.js', async (importOriginal) => ({ ...(await importOriginal()), LOGIN_PAGE: '/frescopa/login' }));

const ORIGIN = 'https://assets.example.com';
const env = { HELIX_ORIGIN: 'https://main--repo--owner.aem.page' };

const PUBLIC_IMAGE = '/frescopa/media_1aaa.png';
const PRIVATE_IMAGE = '/frescopa/media_1bbb.png';

const LOGIN_PLAIN_HTML = `<div><div class="login"><div><div><picture>
  <source type="image/webp" srcset="./media_1aaa.png?width=2000&#x26;format=webply&#x26;optimize=medium" media="(min-width: 600px)">
  <source type="image/webp" srcset="./media_1aaa.png?width=750&#x26;format=webply&#x26;optimize=medium, ./media_1ccc.png?width=1500 2x">
  <img loading="lazy" alt="" src="./media_1aaa.png?width=750&#x26;format=png&#x26;optimize=medium" width="500" height="295">
</picture></div></div></div></div>`;

function request(path, user) {
  const req = new Request(`${ORIGIN}${path}`);
  req.cookies = {};
  if (user) {
    req.user = user;
  }
  return req;
}

describe('withPublicMediaAccess (foldered company demo)', () => {
  let fetchMock;

  beforeEach(() => {
    fetchMock = vi.fn(async (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === '/frescopa/login.plain.html') {
        return new Response(LOGIN_PLAIN_HTML, { status: 200 });
      }
      return new Response('image', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const fetchedPaths = () => fetchMock.mock.calls.map(([req]) => new URL(req.url).pathname);

  it('serves media referenced by the login page to anonymous users', async () => {
    const resp = await withPublicMediaAccess(request(`${PUBLIC_IMAGE}?width=750&format=png`), env);
    expect(resp.status).toBe(200);
    expect(fetchedPaths()).toEqual(['/frescopa/login.plain.html', PUBLIC_IMAGE]);
    expect(fetchMock.mock.calls.every(([req]) => req.url.startsWith(env.HELIX_ORIGIN))).toBe(true);
  });

  it('finds media in all srcset candidates', async () => {
    const resp = await withPublicMediaAccess(request('/frescopa/media_1ccc.png?width=1500'), env);
    expect(resp.status).toBe(200);
  });

  it.each([
    PRIVATE_IMAGE,
    // same file under a different path prefix
    '/media_1aaa.png', `/frescopa/login${PUBLIC_IMAGE}`,
    `/blocks${PUBLIC_IMAGE}`,
    // different file name variant of the same media
    '/frescopa/media_1aaa.jpg',
  ])('redirects anonymous users to the login page for %s', async (path) => {
    const resp = await withPublicMediaAccess(request(path), env);
    expect(resp.status).toBe(302);
    expect(new URL(resp.headers.get('Location')).pathname).toBe('/login');
    expect(fetchedPaths()).toEqual(['/frescopa/login.plain.html']);
  });

  it('redirects anonymous users if the login page cannot be loaded', async () => {
    fetchMock.mockImplementation(async () => new Response('Not Found', { status: 404 }));
    const resp = await withPublicMediaAccess(request(PUBLIC_IMAGE), env);
    expect(resp.status).toBe(302);
  });

  it('does nothing for logged in users', async () => {
    expect(await withPublicMediaAccess(request(PRIVATE_IMAGE, { email: 'a@example.com' }), env)).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
