import { Module } from '@nestjs/common';
import { AccessAuditController } from './access-audit.controller';
import { AccessAuditReportService } from './access-audit-report.service';
import { AuditModule } from './audit.module';
import { AudioModule } from '../audio/audio.module';
import { PrismaModule } from '../../prisma/prisma.module';

/**
 * Receives the events reported by the web client. It is kept apart from
 * AuditModule because checking a recording depends on AudioModule, which already
 * depends on AuditModule.
 */
@Module({
  imports: [PrismaModule, AuditModule, AudioModule],
  controllers: [AccessAuditController],
  providers: [AccessAuditReportService],
})
export class AccessAuditReportModule {}
