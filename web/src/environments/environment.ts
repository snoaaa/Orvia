import packageInfo from '../../package.json';

export const environment = {
  appVersion: packageInfo.version,
  production: false,
  apiUrl: 'http://localhost:8084',
  // Left empty: the login page loads the Google Web client ID from the API
  // (GET /auth/google/config → first entry of GOOGLE_CLIENT_IDS in api/.env).
  // Set it here only if you want the portal to use a different client ID.
  googleClientId: ''
};
