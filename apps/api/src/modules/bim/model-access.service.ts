import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  apsProviderRefSchema,
  MODEL_ACCESS_EXPIRES_IN_SECONDS_MAX,
  parseAutodeskTokenTimeoutMs,
  type ModelAccessAps,
} from '@nexus/shared';
import { z } from 'zod';
import type { AccessContext } from '../../common/auth/access-context.js';
import { UnavailableException } from '../../common/http/unavailable.js';
import { MODEL_HOST, ModelHostUnavailableError, type ModelHost } from './autodesk/model-host.js';
import { MODELS_REPOSITORY, type ModelsRepository } from './models.repository.js';
import { OncePerInterval } from '../../common/logging/once-per-interval.js';

/** The fixed texts of the 503 (docs/10 "Errors"). Never Autodesk's text. */
const TIMEOUT_DETAIL = 'The model host did not answer in time.';
const UNAVAILABLE_DETAIL = 'The model host is not available.';

const isUuid = (value: string): boolean => z.uuid().safeParse(value).success;

/**
 * Model access (P2-38; ADR 0025): the URN, the region and a short viewer token for the current version of one
 * model, so that the browser streams the model from Autodesk and Nexus carries no model bytes.
 *
 * The order of one call:
 * 1. the per-user limit (30 a minute over all models), counted before this service, by the PerUserLimitGuard
 *    (`@PerUserLimit` on the route): for every signed-in call, before the permission and the project scope checks.
 *    Past it: 429 `model_access_rate_limited` with `Retry-After`, and nothing is read or asked of Autodesk. A call
 *    that ends as a 403, a 404 or a 503 counts too. A call with no valid token is a 401 and is not counted;
 * 2. the model: a live model of the project in the path, in the caller's scope, with a current `aps_viewable`
 *    version, while the feature flag `project.bim` is on. Anything else is a 404, all alike;
 * 3. the token, from the model host, within `bim.autodesk_token_timeout_ms`. A failure of any kind is a 503
 *    `model_host_unavailable`; the reason is logged as a fixed word.
 *
 * The token is never logged here: no log line of this file holds anything of the answer.
 */
@Injectable()
export class ModelAccessService {
  private readonly logger = new Logger(ModelAccessService.name);
  /** A stored `provider_ref` that cannot be used is logged once an hour per model, not on every call. */
  private readonly badProviderRef = new OncePerInterval(undefined, undefined, () => Date.now());
  /** A bad timeout setting is logged when it changes, not on every call. */
  private warnedTimeoutSetting = false;

  constructor(
    @Inject(MODELS_REPOSITORY) private readonly repository: ModelsRepository,
    @Inject(MODEL_HOST) private readonly host: ModelHost,
  ) {}

  async access(
    caller: { userId: string; access: AccessContext },
    projectId: string,
    modelId: string,
  ): Promise<ModelAccessAps> {
    const target = isUuid(modelId)
      ? await this.repository.accessTarget(caller.access, projectId, modelId)
      : null;
    if (!target) throw new NotFoundException('Model not found.');

    // The database CHECK keeps `provider_ref` to this form. A row that still disagrees cannot be opened: a 503,
    // because the model is there and it is the stored link to the model host that is wrong. The line names the
    // model only (a checked UUID): nothing of the stored value, no token, no address.
    const ref = apsProviderRefSchema.safeParse(target.providerRef);
    if (!ref.success) {
      if (this.badProviderRef.allow(modelId)) {
        this.logger.warn(`Model ${modelId}: the stored provider_ref is not a URN and a region`);
      }
      throw new UnavailableException('model_host_unavailable', UNAVAILABLE_DETAIL);
    }

    const timeout = parseAutodeskTokenTimeoutMs(target.tokenTimeoutSetting);
    if (timeout.invalid && !this.warnedTimeoutSetting) {
      this.logger.warn('bim.autodesk_token_timeout_ms is invalid; using the fallback');
    }
    this.warnedTimeoutSetting = timeout.invalid;

    try {
      const token = await this.host.viewerToken(target.sourceVersionId, timeout.timeoutMs);
      return {
        delivery: 'aps_viewable',
        versionId: target.versionId,
        urn: ref.data.urn,
        region: ref.data.region,
        token: token.token,
        expiresAt: new Date(token.expiresAtMs).toISOString(),
        // Whole seconds, counted now by the server: the browser's clock plays no part.
        expiresInSeconds: Math.min(
          MODEL_ACCESS_EXPIRES_IN_SECONDS_MAX,
          Math.max(1, Math.floor(token.remainingMs / 1000)),
        ),
      };
    } catch (error) {
      // The host throws only this, with a fixed reason. Anything else is treated the same and not repeated.
      const reason = error instanceof ModelHostUnavailableError ? error.reason : 'error';
      this.logger.warn(`Model version ${target.versionId}: no viewer token (${reason})`);
      throw new UnavailableException(
        'model_host_unavailable',
        reason === 'timeout' ? TIMEOUT_DETAIL : UNAVAILABLE_DETAIL,
      );
    }
  }
}
