import { useAppSession } from "@/view-models";
import { LoginView } from "@/views";
import { Redirect } from "expo-router";

/** Route of the sign-in screen (#132). An authenticated user is sent back to the app home. */
export default function LoginRoute() {
  const { isAuthenticated } = useAppSession();
  if (isAuthenticated) {
    return <Redirect href="/" />;
  }
  return <LoginView />;
}
