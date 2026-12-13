-- Agentic assistant: conversations per member and farm, an append-only message
-- log, and action proposals that run only after a member approves them.
CREATE TYPE agent_message_role AS ENUM ('USER', 'ASSISTANT', 'TOOL');
CREATE TYPE agent_proposal_status AS ENUM (
  'PENDING', 'APPROVED', 'REJECTED', 'EXECUTED', 'FAILED'
);

CREATE TABLE agent_conversation (
  id uuid PRIMARY KEY,
  farm_id uuid NOT NULL REFERENCES farm(id),
  user_id uuid NOT NULL REFERENCES app_user(id),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- No FK to farm_membership: removing a member keeps their history. Access is
  -- re-checked against current membership on every read and write.
  UNIQUE (farm_id, id)
);
CREATE INDEX agent_conversation_user_idx
  ON agent_conversation(farm_id, user_id, updated_at DESC);

CREATE TABLE agent_message (
  id uuid PRIMARY KEY,
  farm_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq > 0),
  role agent_message_role NOT NULL,
  content jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, seq),
  FOREIGN KEY (farm_id, conversation_id)
    REFERENCES agent_conversation(farm_id, id)
);

CREATE TABLE agent_action_proposal (
  id uuid PRIMARY KEY,
  farm_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  tool_call_id text NOT NULL CHECK (length(tool_call_id) BETWEEN 1 AND 200),
  tool_name text NOT NULL CHECK (length(tool_name) BETWEEN 1 AND 100),
  input jsonb NOT NULL,
  summary text NOT NULL CHECK (length(summary) BETWEEN 1 AND 500),
  status agent_proposal_status NOT NULL DEFAULT 'PENDING',
  result jsonb,
  error_code text,
  decided_by uuid REFERENCES app_user(id),
  decided_at timestamptz,
  reject_reason text CHECK (reject_reason IS NULL OR length(reject_reason) <= 500),
  executed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (farm_id, id),
  UNIQUE (conversation_id, tool_call_id),
  FOREIGN KEY (farm_id, conversation_id)
    REFERENCES agent_conversation(farm_id, id),
  CHECK ((status = 'PENDING') = (decided_at IS NULL)),
  CHECK ((status = 'PENDING') = (decided_by IS NULL)),
  CHECK ((status = 'EXECUTED') = (executed_at IS NOT NULL))
);
CREATE INDEX agent_action_proposal_conversation_idx
  ON agent_action_proposal(farm_id, conversation_id, created_at);
