import { createServerClient } from "@supabase/ssr";
import { NextResponse } from "next/server";

// Pages and API routes can only read the login cookies. When the access token has
// expired, this renews it first and saves the new cookies, so people stay logged in.
// It does not decide who may see what: every page and route still checks the user.
export async function proxy(request) {
  let response = NextResponse.next({ request });
  const url = process.env.SUPABASE_URL?.trim();
  const anonKey = process.env.SUPABASE_ANON_KEY?.trim();

  if (!url || !anonKey) {
    return response;
  }

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        // The page or route behind this request needs the new cookies too.
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) =>
          response.cookies.set(name, value, options),
        );
        response.headers.set("Cache-Control", "private, no-store");
      },
    },
  });

  try {
    // Only contacts Supabase when the token has to be renewed.
    await supabase.auth.getSession();
  } catch (error) {
    console.error(
      `[auth] Could not renew a login: ${error instanceof Error ? error.message : error}`,
    );
  }

  return response;
}

export const config = {
  // Logging in and out write their own cookies; static files need none.
  matcher: ["/((?!api/auth/|_next/static|_next/image|icon.svg|.*\\.png$).*)"],
};
