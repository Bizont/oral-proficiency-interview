import { Module } from '@nestjs/common';
import { ClassSummaryController } from './class-summary.controller';
import { ClassSummaryService } from './class-summary.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuditModule } from '../audit/audit.module';

@Module({
  imports: [PrismaModule, AuditModule],
  controllers: [ClassSummaryController],
  providers: [ClassSummaryService],
  exports: [ClassSummaryService],
})
export class ClassSummaryModule {}
