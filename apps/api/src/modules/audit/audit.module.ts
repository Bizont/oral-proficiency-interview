import { Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { AuditController } from './audit.controller';
import { AccessAuditService } from './access-audit.service';
import { AccessAuditQueryService } from './access-audit-query.service';
import { PrismaModule } from '../../prisma/prisma.module';

@Module({
    imports: [PrismaModule],
    controllers: [AuditController],
    providers: [AuditService, AccessAuditService, AccessAuditQueryService],
    exports: [AuditService, AccessAuditService],
})
export class AuditModule { }
