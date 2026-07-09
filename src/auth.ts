import type http from 'node:http';

export function isLoopbackHost(host: string): boolean {
  let hostname = host.trim().toLowerCase();
  if (hostname.includes(':')) {
    if (hostname.startsWith('[')) {
      const closingBracket = hostname.indexOf(']');
      if (closingBracket !== -1) {
        hostname = hostname.substring(1, closingBracket);
      } else {
        hostname = hostname.split(':')[0];
      }
    } else {
      hostname = hostname.split(':')[0];
    }
  }
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname.startsWith('127.');
}

export function validateHostStartup(host: string, env: NodeJS.ProcessEnv): void {
  const authMode = env.AUTH_MODE || 'off';
  if (authMode === 'off') {
    const allowPublic = env.ALLOW_UNAUTHENTICATED_PUBLIC === 'true';
    if (!allowPublic && !isLoopbackHost(host)) {
      throw new Error(`Startup rejected: non-loopback host '${host}' is not allowed when AUTH_MODE=off unless ALLOW_UNAUTHENTICATED_PUBLIC=true is set.`);
    }
  }
}

export interface AuthResult {
  authenticated: boolean;
  statusCode?: number;
  errorMessage?: string;
}

export function verifyRequestAuth(
  req: http.IncomingMessage,
  env: NodeJS.ProcessEnv
): AuthResult {
  const method = req.method || 'GET';
  const urlStr = req.url || '/';
  const pathname = urlStr.split('?')[0] || '/';

  // 1. Health check bypass
  if (pathname === '/health' || pathname === '/api/health' || pathname === '/ready' || pathname === '/api/ready') {
    return { authenticated: true };
  }

  // 2. Determine if the path requires authentication
  let requiresAuth = false;
  if (pathname.startsWith('/api/')) {
    requiresAuth = true;
  } else if (method === 'GET' && /^\/sites\/[^/]+\/site-data\.json$/i.test(pathname)) {
    requiresAuth = true;
  }

  const authMode = env.AUTH_MODE || 'off';

  if (!requiresAuth) {
    if (authMode === 'off' && env.ALLOW_UNAUTHENTICATED_PUBLIC !== 'true') {
      const hostHeader = req.headers.host || '';
      if (!isLoopbackHost(hostHeader)) {
        return {
          authenticated: false,
          statusCode: 403,
          errorMessage: 'Forbidden: Public access is disabled when AUTH_MODE=off. Use a loopback address or set ALLOW_UNAUTHENTICATED_PUBLIC=true.'
        };
      }
    }
    return { authenticated: true };
  }

  // From here on, auth is required.
  if (authMode === 'off') {
    if (env.ALLOW_UNAUTHENTICATED_PUBLIC !== 'true') {
      const hostHeader = req.headers.host || '';
      if (!isLoopbackHost(hostHeader)) {
        return {
          authenticated: false,
          statusCode: 403,
          errorMessage: 'Forbidden: Public access is disabled when AUTH_MODE=off.'
        };
      }
    }
    return { authenticated: true };
  }

  if (authMode === 'operator-token') {
    const operatorToken = env.OPERATOR_TOKEN;
    if (!operatorToken) {
      return {
        authenticated: false,
        statusCode: 401,
        errorMessage: 'Unauthorized: Operator token is not configured on the server.'
      };
    }
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return {
        authenticated: false,
        statusCode: 401,
        errorMessage: 'Unauthorized: Missing or invalid Authorization header scheme.'
      };
    }
    const token = authHeader.substring(7);
    if (token !== operatorToken) {
      return {
        authenticated: false,
        statusCode: 401,
        errorMessage: 'Unauthorized: Invalid operator token.'
      };
    }
    return { authenticated: true };
  }

  if (authMode === 'cloudflare-access') {
    const emailHeader = req.headers['cf-access-authenticated-user-email'];
    const email = Array.isArray(emailHeader) ? emailHeader.join('') : emailHeader;
    if (!email || email.trim() === '') {
      return {
        authenticated: false,
        statusCode: 401,
        errorMessage: 'Unauthorized: Missing Cloudflare Access authenticated email header.'
      };
    }

    const jwtHeader = req.headers['cf-access-jwt-assertion'];
    const jwt = Array.isArray(jwtHeader) ? jwtHeader.join('') : jwtHeader;
    if (!jwt || jwt.trim() === '') {
      return {
        authenticated: false,
        statusCode: 401,
        errorMessage: 'Unauthorized: Missing Cloudflare Access JWT assertion header.'
      };
    }

    return { authenticated: true };
  }

  if (authMode === 'trusted-proxy') {
    const trustedProxySecret = env.TRUSTED_PROXY_SECRET;
    if (!trustedProxySecret) {
      return {
        authenticated: false,
        statusCode: 401,
        errorMessage: 'Unauthorized: Trusted proxy secret is not configured on the server.'
      };
    }
    const proxySecretHeader = req.headers['x-auth-proxy-secret'];
    if (!proxySecretHeader || proxySecretHeader !== trustedProxySecret) {
      return {
        authenticated: false,
        statusCode: 401,
        errorMessage: 'Unauthorized: Missing or invalid proxy secret.'
      };
    }
    const forwardedUser = req.headers['x-forwarded-user'];
    if (!forwardedUser || (Array.isArray(forwardedUser) ? forwardedUser.join('') : forwardedUser).trim() === '') {
      return {
        authenticated: false,
        statusCode: 401,
        errorMessage: 'Unauthorized: Missing user identification.'
      };
    }
    return { authenticated: true };
  }

  return {
    authenticated: false,
    statusCode: 401,
    errorMessage: `Unauthorized: Unknown or unsupported authentication mode '${authMode}'.`
  };
}
