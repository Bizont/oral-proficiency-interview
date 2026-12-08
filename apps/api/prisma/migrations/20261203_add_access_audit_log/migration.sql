-- CreateTable
CREATE TABLE [dbo].[access_audit_log] (
    [id] INT NOT NULL IDENTITY(1,1),
    [event_id] UNIQUEIDENTIFIER NOT NULL,
    [action] NVARCHAR(50) NOT NULL,
    [origin] NVARCHAR(10) NOT NULL,
    [actor_type] NVARCHAR(10) NOT NULL,
    [actor_user_id] INT,
    [actor_subject] NVARCHAR(255),
    [student_id] INT,
    [assessment_id] INT,
    [class_id] INT,
    [recording_id] INT,
    [cycle_id] INT,
    [context] NVARCHAR(100) NOT NULL,
    [record_count] INT,
    [details] NVARCHAR(1000),
    [client_occurred_at] DATETIME2,
    [recorded_at] DATETIME2 NOT NULL CONSTRAINT [access_audit_log_recorded_at_df] DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT [access_audit_log_pkey] PRIMARY KEY CLUSTERED ([id]),
    CONSTRAINT [access_audit_log_event_id_key] UNIQUE NONCLUSTERED ([event_id])
);

-- CreateIndex
CREATE NONCLUSTERED INDEX [access_audit_log_recorded_at_idx] ON [dbo].[access_audit_log]([recorded_at]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [access_audit_log_action_idx] ON [dbo].[access_audit_log]([action]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [access_audit_log_actor_user_id_idx] ON [dbo].[access_audit_log]([actor_user_id]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [access_audit_log_cycle_id_idx] ON [dbo].[access_audit_log]([cycle_id]);
