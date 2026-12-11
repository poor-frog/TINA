/** Home — TINA Production User UI (end-user shell).
 *  The developer Dockview workbench lives at `/terminal` (`/terminal/meetings/<id>`). */
import { WebApp } from "../web/WebApp";
import { cookies } from "next/headers";
import { AUTH_COOKIE } from "./api/auth/adminApi";
import { getLandingProviders } from "./api/auth/[...nextauth]/authOptions";

export default async function Page() {
  if ((await cookies()).has(AUTH_COOKIE)) return <WebApp />;

  return <WebApp initialLandingProviders={getLandingProviders()} />;
}
