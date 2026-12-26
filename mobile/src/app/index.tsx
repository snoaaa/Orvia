import { Redirect } from "expo-router";

/**
 * Temporary (#132): open the mobile app on the sign-in screen so the design can be reviewed.
 * Restore the ChatView route (or replace this with the real auth gating) when the sign-in
 * logic lands.
 */
export default function IndexRoute() {
  return <Redirect href="/login" />;
}
