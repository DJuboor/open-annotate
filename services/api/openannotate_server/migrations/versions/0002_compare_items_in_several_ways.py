"""Compare items in several ways

Revision: 0002
Follows: 0001
"""

import pgvector.sqlalchemy
import sqlalchemy as sa
from alembic import op

revision = '0002'
down_revision = '0001'
branch_labels = None
depends_on = None

# Of these only the thumbnail was compared. Now several frames, slices or parts are.
_SEEN_IN_PART = "(items.modality IN ('video', 'volume', 'pointcloud') OR items.levels_key IS NOT NULL)"
_IS_TEXT = "items.modality IN ('text', 'chat')"
_HAS_ONLY_TEXTS = "datasets.modalities - ARRAY['text', 'chat'] = '{}'"


def upgrade() -> None:
    # Until now texts and chats were compared by their words, and everything else by its looks.
    for table in ('item_embeddings', 'dataset_maps'):
        op.add_column(table, sa.Column('way', sa.String(length=8), server_default='look', nullable=False))
        op.alter_column(table, 'way', server_default=None)
    op.execute(f"""
        UPDATE item_embeddings SET way = 'words' FROM items
        WHERE items.id = item_id AND {_IS_TEXT}
    """)
    op.execute(f"""
        UPDATE dataset_maps SET way = 'words' FROM datasets
        WHERE datasets.id = dataset_id AND {_HAS_ONLY_TEXTS}
    """)
    # Under another name these stay of use until the files are read again.
    op.execute(f"""
        UPDATE item_embeddings SET model = 'built-in-1-thumbnail' FROM items
        WHERE items.id = item_id AND model = 'built-in-1' AND {_SEEN_IN_PART}
    """)
    op.execute(f"""
        UPDATE dataset_maps SET model = 'built-in-1-thumbnail'
        WHERE model = 'built-in-1' AND EXISTS (
            SELECT FROM items WHERE items.dataset_id = dataset_maps.dataset_id AND {_SEEN_IN_PART}
        )
    """)
    op.drop_constraint(op.f('pk_item_embeddings'), 'item_embeddings', type_='primary')
    op.create_primary_key(op.f('pk_item_embeddings'), 'item_embeddings', ['item_id', 'way'])
    op.alter_column('item_embeddings', 'embedding',
               existing_type=pgvector.sqlalchemy.halfvec.HALFVEC(dim=768),
               nullable=True)
    op.drop_index(op.f('ix_dataset_maps_dataset_id_id'), table_name='dataset_maps')
    op.create_index(op.f('ix_dataset_maps_dataset_id_way_id'), 'dataset_maps', ['dataset_id', 'way', 'id'], unique=False)


def downgrade() -> None:
    # There is room for one vector of each item, and for the maps that these make.
    op.execute(f"""
        DELETE FROM item_embeddings USING items
        WHERE items.id = item_id
            AND (embedding IS NULL OR way <> CASE WHEN {_IS_TEXT} THEN 'words' ELSE 'look' END)
    """)
    op.execute(f"""
        DELETE FROM dataset_maps USING datasets
        WHERE datasets.id = dataset_id
            AND (count = 0 OR way <> CASE WHEN {_HAS_ONLY_TEXTS} THEN 'words' ELSE 'look' END)
    """)
    for table in ('item_embeddings', 'dataset_maps'):
        op.execute(f"UPDATE {table} SET model = 'built-in-1' WHERE model = 'built-in-1-thumbnail'")
    op.drop_index(op.f('ix_dataset_maps_dataset_id_way_id'), table_name='dataset_maps')
    op.create_index(op.f('ix_dataset_maps_dataset_id_id'), 'dataset_maps', ['dataset_id', 'id'], unique=False)
    op.alter_column('item_embeddings', 'embedding',
               existing_type=pgvector.sqlalchemy.halfvec.HALFVEC(dim=768),
               nullable=False)
    op.drop_constraint(op.f('pk_item_embeddings'), 'item_embeddings', type_='primary')
    op.create_primary_key(op.f('pk_item_embeddings'), 'item_embeddings', ['item_id'])
    op.drop_column('item_embeddings', 'way')
    op.drop_column('dataset_maps', 'way')
