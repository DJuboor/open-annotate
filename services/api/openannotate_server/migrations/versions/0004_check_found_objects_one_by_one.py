"""Check found objects one by one

Revision: 0004
Follows: 0003
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql
from sqlalchemy.dialects import postgresql
revision = '0004'
down_revision = '0003'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table('found_objects',
    sa.Column('project_id', sa.Uuid(), nullable=False),
    sa.Column('task_id', sa.Uuid(), nullable=False),
    sa.Column('suggestion_id', sa.Uuid(), nullable=True),
    sa.Column('label_id', sa.Uuid(), nullable=False),
    sa.Column('class_id', sa.String(length=64), nullable=False),
    sa.Column('kind', sa.String(length=16), nullable=False),
    sa.Column('data', postgresql.JSONB(none_as_null=True, astext_type=sa.Text()), nullable=True),
    sa.Column('confidence', sa.Double(), nullable=True),
    sa.Column('place', sa.Double(), nullable=False),
    sa.Column('draw', sa.Double(), nullable=False),
    sa.Column('held_by', sa.Uuid(), nullable=True),
    sa.Column('held_until', sa.DateTime(timezone=True), nullable=True),
    sa.Column('verdict', sa.String(length=8), nullable=True),
    sa.Column('became', sa.String(length=64), nullable=True),
    sa.Column('decided_by', sa.Uuid(), nullable=True),
    sa.Column('decided_at', sa.DateTime(timezone=True), nullable=True),
    sa.Column('id', sa.Uuid(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.ForeignKeyConstraint(['task_id'], ['tasks.id'], name=op.f('fk_found_objects_task_id'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_found_objects')),
    sa.UniqueConstraint('task_id', 'label_id', name=op.f('uq_found_objects_task_id_label_id'))
    )
    op.create_index('ix_found_objects_by_chance', 'found_objects', ['project_id', 'class_id', 'draw'], unique=False, postgresql_where=sa.text('verdict IS NULL'))
    op.create_index('ix_found_objects_decided', 'found_objects', ['project_id', 'task_id'], unique=False, postgresql_where=sa.text('verdict IS NOT NULL'))
    op.create_index('ix_found_objects_least_sure', 'found_objects', ['project_id', 'class_id', 'place', 'id'], unique=False, postgresql_where=sa.text('verdict IS NULL'))


def downgrade() -> None:
    op.drop_index('ix_found_objects_least_sure', table_name='found_objects', postgresql_where=sa.text('verdict IS NULL'))
    op.drop_index('ix_found_objects_decided', table_name='found_objects', postgresql_where=sa.text('verdict IS NOT NULL'))
    op.drop_index('ix_found_objects_by_chance', table_name='found_objects', postgresql_where=sa.text('verdict IS NULL'))
    op.drop_table('found_objects')
