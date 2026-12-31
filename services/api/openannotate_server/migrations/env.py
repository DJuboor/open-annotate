"""Alembic entry point. The connection comes from openannotate_server.migrate."""

from alembic import context

from openannotate_server.models import Base

context.configure(
    connection=context.config.attributes["connection"],
    target_metadata=Base.metadata,
    compare_type=True,
    transaction_per_migration=True,
)
with context.begin_transaction():
    context.run_migrations()
