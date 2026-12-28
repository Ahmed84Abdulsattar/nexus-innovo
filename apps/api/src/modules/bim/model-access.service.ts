import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  apsProviderRefSchema,
  MODEL_ACCESS_EXPIRES_IN_SECONDS_MAX,
  MODEL_ACCESS_MAX_PER_USER_PER_MINUTE,
  parseAutodeskTokenTimeoutMs,
  type ModelAccessAps,
} from '@nexus/shared';
import { z } from 'zod';
import type { AccessContext } from '../../common/auth/access-context.js';
import { UnavailableException } from '../../common/http/unavailable.js';
import { FixedWindowLimiter } from '../../common/rate-limit/fixed-window-limiter.js';
import { TooManyRequestsException } from '../../common/rate-limit/rate-limit.js';
import { MODEL_HOST, ModelHostUnavailableError, type ModelHost } from './autodesk/model-host.js';
import { MODELS_REPOSITORY, type ModelsRepository } from './models.repository.js';

/** The fixed texts of the 503 (docs/10 "Errors"). Never Autodesk's text. */
const TIMEOUT_DETAIL = 'The model host did not answer in time.';
const UNAVAILABLE_DETAIL = 'The model host is not available.';
const RATE_LIMITED_DETAIL = 'Too many model access calls. Try again later.';

const isUuid = (value: string): boolean => z.uuid().safeParse(value).success;

/**
 * Model access (P2-38; ADR 0025): the URN, the region and a short viewer token for the current version of one
 * model, so that the browser streams the model from Autodesk and Nexus carries no model bytes.
 *
 * The order of one call:
 * 1. the per-user limit (30 a minute over all models). Past it: 429 `model_access_rate_limited` with `Retry-After`,
 *    and nothing is read or asked of Autodesk. A call that ends as a 404 or a 503 counts too;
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
  /** In memory, per API instance, like the other request limits (docs/08 section 6). */
  private readonly limiter = new FixedWindowLimiter(MODEL_ACCESS_MAX_PER_USER_PER_MINUTE);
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
    // The key is the caller's own id from the verified token, never a value the client chose.
    const limit = this.limiter.hit(caller.userId);
    if (!limit.allowed) {
      throw new TooManyRequestsException(limit.retryAfterSeconds, {
        code: 'model_access_rate_limited',
        message: RATE_LIMITED_DETAIL,
      });
    }

    const target = isUuid(modelId)
      ? await this.repository.accessTarget(caller.access, projectId, modelId)
      : null;
    if (!target) throw new NotFoundException('Model not found.');

    // The database CHECK keeps `provider_ref` to this form. A row that still disagrees cannot be opened.
    const ref = apsProviderRefSchema.safeParse(target.providerRef);
    if (!ref.success) {
      this.logger.error(
        `Model version ${target.versionId}: provider_ref is not a URN and a region`,
      );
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
