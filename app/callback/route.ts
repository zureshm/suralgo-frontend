import { NextRequest, NextResponse } from "next/server";

export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get("code");
  const client = req.nextUrl.searchParams.get("client");
  const requestToken = req.nextUrl.searchParams.get("request_token") || req.nextUrl.searchParams.get("requestToken");
  const action = req.nextUrl.searchParams.get("action");
  const status = req.nextUrl.searchParams.get("status");

  console.log("Auth callback received:", { code, client, requestToken, action, status });

  // Redirect to dashboard with code/request_token in URL params, landing on
  // the Account tab (?account). Build the origin from Host/forwarded headers —
  // req.url carries the bind address (0.0.0.0:3000), not the public host.
  const proto = req.headers.get("x-forwarded-proto") || req.nextUrl.protocol.replace(":", "") || "https";
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || req.nextUrl.host;
  const redirectUrl = new URL(`${proto}://${host}/dashboard`);
  redirectUrl.searchParams.set("account", "");
  if (code) {
    redirectUrl.searchParams.set("code", code);
    redirectUrl.searchParams.set("broker", "flattrade");
  }
  if (client) redirectUrl.searchParams.set("client", client);
  if (requestToken) {
    redirectUrl.searchParams.set("request_token", requestToken);
    redirectUrl.searchParams.set("broker", "zerodha");
  }

  return NextResponse.redirect(redirectUrl);
}
