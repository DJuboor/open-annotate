"""Keep the days of recordings where a dataset says so

Revision: 0006
Follows: 0005
"""

import sqlalchemy as sa
from alembic import op

revision = '0006'
down_revision = '0005'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('datasets', sa.Column('keep_dates', sa.Boolean(), server_default='false', nullable=False))


def downgrade() -> None:
    op.drop_column('datasets', 'keep_dates')
