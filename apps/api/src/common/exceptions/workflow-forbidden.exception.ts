import { ForbiddenException } from '@nestjs/common';

/**
 * A request refused with 403 because of the state of the cycle, the class or the
 * assessment, not because of who is asking. The response is the same as for a
 * ForbiddenException, but it is not recorded as an access denial.
 */
export class WorkflowForbiddenException extends ForbiddenException {}
