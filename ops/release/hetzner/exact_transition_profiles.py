"""Closed selection; historical journals keep their original policy and schema."""
import exact_migration_policy as historical
import exact_d5_target_policy as d5_target


def select(item):
    if d5_target.selected(item):
        d5_target.binding(item)
        return d5_target
    return historical
