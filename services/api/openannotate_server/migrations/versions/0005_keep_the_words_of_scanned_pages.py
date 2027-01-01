"""Keep the words of scanned pages

Revision: 0005
Follows: 0004
"""

import sqlalchemy as sa
from alembic import op

revision = '0005'
down_revision = '0004'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('items', sa.Column('words_key', sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column('items', 'words_key')
