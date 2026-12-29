import { Redirect } from "expo-router";

/**
 * Landing route of a share (#136, Android): `expo-sharing` opens the app at `orvia://expo-sharing`. The shared file
 * itself is read by `ShareReceiver`, which sends the user to the documents screen once the checks pass; this route only
 * keeps the router from showing "unmatched route" in the meantime.
 */
export default function ExpoSharingRoute() {
  return <Redirect href="/" />;
}
