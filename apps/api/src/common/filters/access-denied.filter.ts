import { ArgumentsHost, Catch, ForbiddenException, Logger } from '@nestjs/common';
import { ApplicationConfig, BaseExceptionFilter } from '@nestjs/core';
import { FastifyRequest } from 'fastify';
import { AccessAuditService } from '../../modules/audit/access-audit.service';
import { AccessAuditDetails, AccessAuditPrincipal } from '../../modules/audit/access-audit.types';
import { WorkflowForbiddenException } from '../exceptions/workflow-forbidden.exception';

const DEFAULT_REASON = 'FORBIDDEN';
const REASON_CODE = /^[A-Z][A-Z_]*$/;
const INTEGER = /^\d{1,15}$/;

type AuthenticatedRequest = FastifyRequest & { user?: AccessAuditPrincipal };

/**
 * Writes an ACCESS_DENIED entry when an authenticated caller gets a 403 for lack
 * of permission. The response is not changed.
 */
@Catch(ForbiddenException)
export class AccessDeniedFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(AccessDeniedFilter.name);

  constructor(
    private readonly accessAuditService: AccessAuditService,
    private readonly applicationConfig: ApplicationConfig,
  ) {
    super();
  }

  catch(exception: ForbiddenException, host: ArgumentsHost): void {
    // Nest does not await filters, so this chain must never reject
    this.recordDenial(exception, host)
      // Still send the 403 if the entry cannot be stored (the audit service logs the failure)
      .catch(() => undefined)
      .then(() => super.catch(exception, host))
      .catch((error: unknown) => {
        const failure = error instanceof Error ? error.name : 'UnknownError';
        this.logger.error(`Denied request left without a response: ${failure}`);
      });
  }

  private async recordDenial(exception: ForbiddenException, host: ArgumentsHost): Promise<void> {
    if (host.getType() !== 'http') {
      return;
    }

    const request = host.switchToHttp().getRequest<AuthenticatedRequest>();
    // No user means the request failed authentication, not authorization
    if (exception instanceof WorkflowForbiddenException || !request.user) {
      return;
    }

    await this.accessAuditService.logAccess({
      action: 'ACCESS_DENIED',
      principal: request.user,
      context: this.describeOperation(request),
      details: {
        ...this.collectIdentifiers(request.params),
        reason: this.describeReason(exception),
      },
    });
  }

  /** Use the error code of the response as the reason, FORBIDDEN by default. */
  private describeReason(exception: ForbiddenException): string {
    const response = exception.getResponse();
    const error = typeof response === 'object' ? (response as { error?: unknown }).error : null;

    return typeof error === 'string' && REASON_CODE.test(error) ? error : DEFAULT_REASON;
  }

  /** Method and route template without the global prefix. Never the requested URL. */
  private describeOperation(request: AuthenticatedRequest): string {
    const route = request.routeOptions?.url;
    if (!route) {
      return request.method;
    }

    const prefix = this.applicationConfig.getGlobalPrefix().replace(/^\/+|\/+$/g, '');
    const prefixedStart = `/${prefix}/`;
    const path =
      prefix && route.startsWith(prefixedStart) ? route.slice(prefixedStart.length - 1) : route;

    return `${request.method} ${path}`;
  }

  /** Keep the numeric route params, such as the id of the requested record. */
  private collectIdentifiers(params: unknown): AccessAuditDetails {
    const identifiers: AccessAuditDetails = {};

    for (const [name, value] of Object.entries(params ?? {})) {
      if (typeof value === 'string' && INTEGER.test(value)) {
        identifiers[name] = Number(value);
      }
    }

    return identifiers;
  }
}
