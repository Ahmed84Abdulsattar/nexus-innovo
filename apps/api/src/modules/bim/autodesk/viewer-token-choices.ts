/**
 * The viewer token choices (ADR 0025 decision 7, Q430), for the start-up check of `AUTODESK_VIEWER_TOKEN_CHOICE` in
 * `config/env.ts` (Q711). The list lives in the connector's sign-in entry, which only this folder may import
 * (packages/config/eslint/boundaries.js), so it is passed on from here and never copied.
 */
export {
  VIEWER_TOKEN_CHOICES,
  type ViewerTokenChoice,
} from '@nexus/connectors-autodesk-forma/sign-in';
