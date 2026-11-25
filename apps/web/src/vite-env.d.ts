/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The Nexus API origin (docs/04), e.g. http://localhost:3000. A trailing `/v1` is accepted and ignored. */
  readonly VITE_API_BASE_URL?: string;
  /** Local development only: `dev` shows the "Sign in as" picker (needs the API with AUTH_MODE=dev). A build fails if set. */
  readonly VITE_AUTH_MODE?: string;
  /** Local development only: `false` turns the MSW mocks off so the real local API answers. A build fails if set. */
  readonly VITE_USE_MOCKS?: string;
}
