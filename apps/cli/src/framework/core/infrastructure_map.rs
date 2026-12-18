//! # Infrastructure Map Module
//!
//! This module is a cornerstone of this tool, providing a comprehensive representation
//! of all infrastructure components and their relationships. It serves as the source of truth for
//! the entire system architecture and enables infrastructure-as-code capabilities.
//!
//! ## Overview
//!
//! The `InfrastructureMap` tracks all ClickHouse components of the system:
//! - Tables
//! - Views, materialized views and raw SQL resources
//! - Row policies
//!
//! This map enables the framework to:
//! 1. Generate a complete representation of the required infrastructure
//! 2. Compare infrastructure states to determine necessary changes
//! 3. Apply changes to actual infrastructure components
//! 4. Persist infrastructure state for later reference
//!
//! ## Key Components
//!
//! - `InfrastructureMap`: The main struct containing all infrastructure components
//! - `InfraChanges`: Represents changes between two infrastructure states
//! - Change enums: Various enums representing specific types of changes to components
//!
//! ## Usage Flow
//!
//! 1. Generate an `InfrastructureMap` from primitive components
//! 2. Compare maps to determine changes using `diff()`
//! 3. Apply changes to actual infrastructure
//! 4. Store the updated map for future reference
//!
//! This module is essential for maintaining consistency between the defined infrastructure
//! and the actual deployed components.
use super::infrastructure::select_row_policy::SelectRowPolicy;
use super::infrastructure::sql_resource::SqlResource;
use super::infrastructure::table::{Column, OrderBy, Table, TableReference};
use super::infrastructure::view::{Dmv1View, View};
use super::partial_infrastructure_map::LifeCycle;
use super::partial_infrastructure_map::PartialInfrastructureMap;
use crate::cli::display::{show_message_wrapper, Message, MessageType};
use crate::framework::core::infra_reality_checker::find_table_from_infra_map;
use crate::framework::core::infrastructure::materialized_view::MaterializedView;
use crate::framework::core::lifecycle_filter;
use crate::framework::typescript::parser::ensure_typescript_compiled;
use crate::infrastructure::olap::clickhouse::codec_expressions_are_equivalent;
use crate::infrastructure::olap::clickhouse::config::DEFAULT_DATABASE_NAME;
use crate::infrastructure::olap::clickhouse::queries::ClickhouseEngine;
use crate::infrastructure::olap::clickhouse::IgnorableOperation;
use crate::project::Project;
use crate::proto::infrastructure_map::InfrastructureMap as ProtoInfrastructureMap;
use crate::utilities::constants::TYPESCRIPT_MAIN_FILE;
use crate::utilities::secrets::CREDENTIAL_PLACEHOLDER;
use anyhow::{Context, Result};
use protobuf::{EnumOrUnknown, Message as ProtoMessage};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::{fs, mem};

/// Strategy trait for handling database-specific table diffing logic
///
/// Different OLAP engines have different capabilities for handling schema changes.
/// This trait allows database-specific modules to define how table updates should
/// be decomposed into atomic operations that the database can actually perform.
pub trait TableDiffStrategy {
    /// Converts a table update into the appropriate change operations
    /// based on database capabilities. Returns the actual operations
    /// that will be shown to the user in the plan.
    ///
    /// # Arguments
    /// * `before` - The table before changes
    /// * `after` - The table after changes
    /// * `column_changes` - Detailed column-level changes
    /// * `order_by_change` - Changes to the ORDER BY clause
    /// * `partition_by_change` - Changes to the PARTITION BY clause
    /// * `default_database` - The configured default database name for equivalence checks
    ///
    /// # Returns
    /// A vector of `OlapChange` representing the actual operations needed
    fn diff_table_update(
        &self,
        before: &Table,
        after: &Table,
        column_changes: Vec<ColumnChange>,
        order_by_change: OrderByChange,
        partition_by_change: PartitionByChange,
        default_database: &str,
    ) -> Vec<OlapChange>;
}

/// Default table diff strategy for databases that support most ALTER operations
///
/// This strategy assumes the database can handle:
/// - Column additions, removals, and modifications via ALTER TABLE
/// - ORDER BY changes via ALTER TABLE
/// - Primary key changes via ALTER TABLE
///
/// This is suitable for most modern SQL databases.
pub struct DefaultTableDiffStrategy;

impl TableDiffStrategy for DefaultTableDiffStrategy {
    fn diff_table_update(
        &self,
        before: &Table,
        after: &Table,
        column_changes: Vec<ColumnChange>,
        order_by_change: OrderByChange,
        partition_by_change: PartitionByChange,
        _default_database: &str,
    ) -> Vec<OlapChange> {
        // Most databases can handle all changes via ALTER TABLE operations
        // Return the standard table update change
        vec![OlapChange::Table(TableChange::Updated {
            name: before.name.clone(),
            column_changes,
            order_by_change,
            partition_by_change,
            before: before.clone(),
            after: after.clone(),
        })]
    }
}

/// Error types for InfrastructureMap protocol buffer operations
///
/// This enum defines errors that can occur when converting between protocol
/// buffer representations and Rust representations of the infrastructure map.
#[derive(Debug, thiserror::Error)]
#[error("Failed to convert infrastructure map from proto")]
#[non_exhaustive]
pub enum InfraMapProtoError {
    /// Error occurred during protobuf parsing
    #[error("Failed to parse proto message")]
    ProtoParseError(#[from] protobuf::Error),

    /// A required field was missing in the protobuf message
    #[error("Missing required field: {field_name}")]
    MissingField { field_name: String },
}

/// Error types for InfrastructureMap operations
///
/// This enum defines errors that can occur when working with the infrastructure map,
/// particularly when trying to access components that don't exist.
#[derive(Debug, thiserror::Error)]
pub enum InfraMapError {
    /// Error when a table with the specified ID cannot be found
    #[error("Table {table_id} not found in the infrastructure map")]
    TableNotFound { table_id: String },
}
/// Types of primitives that can be represented in the infrastructure
///
/// These represent the core building blocks of the system that can be
/// transformed into infrastructure components.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum PrimitiveTypes {
    /// A data model that defines the structure of data
    DataModel,
    /// A function that processes data
    Function,
    /// A database block for OLAP operations
    DBBlock,
    /// An API for consumption of data
    ConsumptionAPI,
}

/// TODO: delete this DM V1 type
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrimitiveSignature {
    /// Name of the primitive component
    pub name: String,
    /// Type of the primitive component
    pub primitive_type: PrimitiveTypes,
}

impl PrimitiveSignature {
    /// Converts this signature to its protocol buffer representation
    pub fn to_proto(&self) -> crate::proto::infrastructure_map::PrimitiveSignature {
        crate::proto::infrastructure_map::PrimitiveSignature {
            name: self.name.clone(),
            primitive_type: EnumOrUnknown::new(self.primitive_type.to_proto()),
            special_fields: Default::default(),
        }
    }

    pub fn from_proto(proto: crate::proto::infrastructure_map::PrimitiveSignature) -> Self {
        PrimitiveSignature {
            name: proto.name,
            primitive_type: PrimitiveTypes::from_proto(proto.primitive_type.unwrap()),
        }
    }
}

impl PrimitiveTypes {
    /// Converts this primitive type to its protocol buffer representation
    ///
    /// Maps each variant of the enum to the corresponding protocol buffer enum value.
    ///
    /// # Returns
    /// The protocol buffer enum value corresponding to this primitive type
    fn to_proto(&self) -> crate::proto::infrastructure_map::PrimitiveTypes {
        match self {
            PrimitiveTypes::DataModel => {
                crate::proto::infrastructure_map::PrimitiveTypes::DATA_MODEL
            }
            PrimitiveTypes::Function => crate::proto::infrastructure_map::PrimitiveTypes::FUNCTION,
            PrimitiveTypes::DBBlock => crate::proto::infrastructure_map::PrimitiveTypes::DB_BLOCK,
            PrimitiveTypes::ConsumptionAPI => {
                crate::proto::infrastructure_map::PrimitiveTypes::CONSUMPTION_API
            }
        }
    }

    /// Creates a primitive type from its protocol buffer representation
    ///
    /// Maps each protocol buffer enum value to the corresponding Rust enum variant.
    ///
    /// # Arguments
    /// * `proto` - The protocol buffer enum value to convert
    ///
    /// # Returns
    /// The corresponding PrimitiveTypes variant
    pub fn from_proto(proto: crate::proto::infrastructure_map::PrimitiveTypes) -> Self {
        match proto {
            crate::proto::infrastructure_map::PrimitiveTypes::DATA_MODEL => {
                PrimitiveTypes::DataModel
            }
            crate::proto::infrastructure_map::PrimitiveTypes::FUNCTION => PrimitiveTypes::Function,
            crate::proto::infrastructure_map::PrimitiveTypes::DB_BLOCK => PrimitiveTypes::DBBlock,
            crate::proto::infrastructure_map::PrimitiveTypes::CONSUMPTION_API => {
                PrimitiveTypes::ConsumptionAPI
            }
        }
    }
}

/// Represents a change to a database column
///
/// This enum captures the three possible states of change for a column:
/// addition, removal, or update with before and after states.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[allow(clippy::large_enum_variant)]
pub enum ColumnChange {
    /// A new column has been added
    Added {
        column: Column,
        position_after: Option<String>,
    },
    /// An existing column has been removed
    Removed(Column),
    /// An existing column has been modified
    Updated { before: Column, after: Column },
}

/// Represents changes to the order_by configuration of a table
///
/// Tracks the before and after states of the ordering columns.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrderByChange {
    /// Previous ORDER BY configuration
    pub before: OrderBy,
    /// New ORDER BY configuration
    pub after: OrderBy,
}

/// Represents changes to the partition_by configuration of a table
///
/// Tracks the before and after states of the partition expression.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PartitionByChange {
    /// Previous PARTITION BY configuration
    pub before: Option<String>,
    /// New PARTITION BY configuration
    pub after: Option<String>,
}

/// Represents a change to a database table
///
/// This captures the complete picture of table changes, including additions,
/// removals, and detailed updates with column-level changes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[allow(clippy::large_enum_variant)]
pub enum TableChange {
    /// A new table has been added
    Added(Table),
    /// An existing table has been removed
    Removed(Table),
    /// An existing table has been modified
    Updated {
        /// Name of the table that was updated
        name: String,
        /// List of column-level changes
        column_changes: Vec<ColumnChange>,
        /// Changes to the ordering columns
        order_by_change: OrderByChange,
        /// Changes to the partitioning expression
        partition_by_change: PartitionByChange,
        /// Complete representation of the table before changes
        before: Table,
        /// Complete representation of the table after changes
        after: Table,
    },
    /// Only table settings have been modified (can use ALTER TABLE MODIFY SETTING)
    SettingsChanged {
        /// Name of the table
        name: String,
        /// Table settings before the change
        before_settings: Option<std::collections::HashMap<String, String>>,
        /// Table settings after the change
        after_settings: Option<std::collections::HashMap<String, String>>,
        /// Complete table representation for context
        table: Table,
    },
    /// Table-level TTL changed
    TtlChanged {
        name: String,
        before: Option<String>,
        after: Option<String>,
        table: Table,
    },
    /// A validation error occurred - the requested change is not allowed
    ValidationError {
        /// Name of the table
        table_name: String,
        /// Error message explaining why the change is not allowed
        message: String,
        /// Complete representation of the table before the invalid change
        before: Box<Table>,
        /// Complete representation of the table after the invalid change
        after: Box<Table>,
    },
}

/// Generic representation of a change to any infrastructure component
///
/// This type-parametrized enum can represent changes to any serializable
/// component type in a consistent way.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Change<T: Serialize> {
    /// A new component has been added
    Added(Box<T>),
    /// An existing component has been removed
    Removed(Box<T>),
    /// An existing component has been modified
    Updated { before: Box<T>, after: Box<T> },
}

/// Changes to OLAP (database) components
///
/// This includes changes to tables and views.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[allow(clippy::large_enum_variant)]
pub enum OlapChange {
    /// Change to a database table
    Table(TableChange),
    /// Change to a database view (internal alias views for data model versioning)
    Dmv1View(Change<Dmv1View>),
    /// Change to SQL resource (legacy, for raw SQL)
    SqlResource(Change<SqlResource>),
    /// Change to a structured materialized view
    MaterializedView(Change<MaterializedView>),
    /// Change to a structured view (user-defined SELECT views)
    View(Change<View>),
    /// Change to a row policy
    SelectRowPolicy(Change<SelectRowPolicy>),
    /// Explicit operation to populate a materialized view with initial data
    PopulateMaterializedView {
        /// Name of the materialized view
        view_name: String,
        /// Target table that will receive the data
        target_table: String,
        /// Target database (if different from default)
        target_database: Option<String>,
        /// The SELECT statement to populate with
        select_statement: String,
        /// Source tables that data is pulled from
        source_tables: Vec<String>,
        /// Whether to truncate the target table before populating
        should_truncate: bool,
    },
}

/// Represents a change that was blocked by lifecycle policies
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FilteredChange {
    /// The change that was blocked
    pub change: OlapChange,
    /// The reason the change was blocked
    pub reason: String,
}

/// Collection of all changes detected between two infrastructure states
///
/// This struct aggregates changes across all parts of the infrastructure
/// and is the primary output of the difference calculation.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct InfraChanges {
    /// Changes to OLAP (database) components
    pub olap_changes: Vec<OlapChange>,
    /// Changes that were filtered out due to lifecycle policies
    #[serde(default)]
    pub filtered_olap_changes: Vec<FilteredChange>,
}

impl InfraChanges {
    /// Checks if there are any changes in this collection
    ///
    /// Returns true if all change vectors are empty, false otherwise.
    /// This includes filtered changes so users see feedback about blocked operations.
    pub fn is_empty(&self) -> bool {
        self.olap_changes.is_empty() && self.filtered_olap_changes.is_empty()
    }
}

/// Represents the complete infrastructure map of the system, containing all components and their relationships
///
/// Default function for serde to provide default database name
fn default_database_name() -> String {
    DEFAULT_DATABASE_NAME.to_string()
}

/// The `InfrastructureMap` is the central data structure of this tool's infrastructure management.
/// It contains a comprehensive representation of all infrastructure components and their relationships,
/// serving as the source of truth for the entire system architecture.
///
/// Components are organized by type and indexed by appropriate identifiers for efficient lookup.
/// The map can be serialized to/from various formats (JSON, Protocol Buffers) for persistence
/// and can be compared with other maps to detect changes.
///
/// The relationship between the components is maintained by reference rather than by value.
/// Helper methods facilitate navigating the map and finding related components.
///
/// Note: This type has a custom `Serialize` implementation that sorts all JSON keys
/// alphabetically for deterministic output in version-controlled migration files.
#[derive(Debug, Clone, Deserialize)]
pub struct InfrastructureMap {
    #[serde(default = "default_database_name")]
    pub default_database: String,

    /// Collection of database tables indexed by table name
    pub tables: HashMap<String, Table>,

    /// Collection of database views (DMv1 for table aliases) indexed by view name
    pub dmv1_views: HashMap<String, Dmv1View>,

    /// resources that have setup and teardown (legacy, for raw SQL)
    #[serde(default)]
    pub sql_resources: HashMap<String, SqlResource>,

    /// Collection of materialized views indexed by MV name
    #[serde(default)]
    pub materialized_views: HashMap<String, MaterializedView>,

    /// Collection of views indexed by view name
    #[serde(default)]
    pub views: HashMap<String, View>,

    /// Collection of row policies indexed by policy name
    #[serde(default)]
    pub select_row_policies: HashMap<String, SelectRowPolicy>,

    /// Version of the CLI that created or last updated this infrastructure map.
    /// Populated automatically during storage operations.
    /// None for maps created by older CLI versions (pre-version-tracking).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moose_version: Option<String>,

    /// Version of the infrastructure-map data model itself, independent of the
    /// CLI's release version. Populated automatically during storage operations.
    /// None for maps written before this field existed, which may describe
    /// resource kinds this CLI no longer represents. See
    /// `state_storage::check_state_compatibility`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_model_version: Option<u32>,
}

impl InfrastructureMap {
    /// Creates an empty infrastructure map from project configuration.
    ///
    /// This is used when loading state from storage returns None (first migration scenario).
    /// All fields are initialized to empty/default values except `default_database`,
    /// which is extracted from the project's ClickHouse configuration.
    ///
    /// # Why explicit field listing?
    /// This method explicitly lists all fields instead of using `..Default::default()`
    /// to force compiler errors when new fields are added to InfrastructureMap.
    /// This ensures developers must consciously decide: does this new field need
    /// project configuration (like default_database), or can it safely default to empty?
    ///
    /// # Arguments
    /// * `project` - The project context containing configuration
    ///
    /// # Returns
    /// An empty infrastructure map with the database name from project configuration
    pub fn empty_from_project(project: &Project) -> Self {
        Self {
            default_database: project.clickhouse_config.db_name.clone(),
            tables: Default::default(),
            dmv1_views: Default::default(),
            sql_resources: Default::default(),
            materialized_views: Default::default(),
            views: Default::default(),
            select_row_policies: Default::default(),
            moose_version: None,
            data_model_version: None,
        }
    }

    /// Compares this infrastructure map with a target map using a custom table diff strategy
    ///
    /// This method is similar to `diff()` but allows specifying a custom strategy for
    /// handling table differences. This is useful for database-specific behavior where
    /// certain operations need to be decomposed differently (e.g., ClickHouse requiring
    /// drop+create for ORDER BY changes).
    ///
    /// # Arguments
    /// * `target_map` - The target infrastructure map to compare against
    /// * `table_diff_strategy` - Strategy for handling database-specific table diffing
    ///
    /// # Returns
    /// An `InfraChanges` object containing all detected changes
    pub fn diff_with_table_strategy(
        &self,
        target_map: &InfrastructureMap,
        table_diff_strategy: &dyn TableDiffStrategy,
        respect_life_cycle: bool,
        is_production: bool,
        ignore_ops: &[IgnorableOperation],
    ) -> InfraChanges {
        let mut changes = InfraChanges::default();

        // Tables (using custom strategy)
        tracing::info!("Analyzing changes in Tables...");
        let olap_changes_len_before = changes.olap_changes.len();
        Self::diff_tables_with_strategy(
            &self.tables,
            &target_map.tables,
            &mut changes.olap_changes,
            &mut changes.filtered_olap_changes,
            table_diff_strategy,
            respect_life_cycle,
            &target_map.default_database,
            ignore_ops,
        );
        let table_changes = changes.olap_changes.len() - olap_changes_len_before;
        tracing::info!("Table changes detected: {}", table_changes);

        // DMv1 Views (table aliases)
        Self::diff_dmv1_views(
            &self.dmv1_views,
            &target_map.dmv1_views,
            &mut changes.olap_changes,
        );

        // SQL Resources
        tracing::info!("Analyzing changes in SQL Resources...");
        let olap_changes_len_before = changes.olap_changes.len();
        Self::diff_sql_resources(
            &self.sql_resources,
            &target_map.sql_resources,
            &mut changes.olap_changes,
        );
        let sql_resource_changes = changes.olap_changes.len() - olap_changes_len_before;
        tracing::info!("SQL Resource changes detected: {}", sql_resource_changes);

        // Materialized Views
        tracing::info!("Analyzing changes in Materialized Views...");
        let olap_changes_len_before = changes.olap_changes.len();
        Self::diff_materialized_views(
            &self.materialized_views,
            &target_map.materialized_views,
            &target_map.tables,
            is_production,
            &self.default_database,
            &mut changes.olap_changes,
            &mut changes.filtered_olap_changes,
            respect_life_cycle,
        );
        let mv_changes = changes.olap_changes.len() - olap_changes_len_before;
        tracing::info!("Materialized View changes detected: {}", mv_changes);

        // Views
        tracing::info!("Analyzing changes in Views...");
        let olap_changes_len_before = changes.olap_changes.len();
        Self::diff_views(
            &self.views,
            &target_map.views,
            &self.default_database,
            &mut changes.olap_changes,
        );
        let view_changes = changes.olap_changes.len() - olap_changes_len_before;
        tracing::info!("View changes detected: {}", view_changes);

        // Row Policies
        tracing::info!("Analyzing changes in Row Policies...");
        let olap_changes_len_before = changes.olap_changes.len();
        Self::diff_select_row_policies(
            &self.select_row_policies,
            &target_map.select_row_policies,
            &mut changes.olap_changes,
        );
        let row_policy_changes = changes.olap_changes.len() - olap_changes_len_before;
        tracing::info!("Row policy changes detected: {}", row_policy_changes);

        // Summary
        tracing::info!(
            "Total changes detected - OLAP: {}",
            changes.olap_changes.len()
        );

        changes
    }

    /// Compare views between two infrastructure maps and compute the differences
    ///
    /// This method identifies added, removed, and updated views by comparing
    /// the source and target view maps.
    ///
    /// # Arguments
    /// * `self_views` - HashMap of source views to compare from
    /// * `target_views` - HashMap of target views to compare against
    /// * `olap_changes` - Mutable vector to collect the identified changes
    ///
    /// # Returns
    /// A tuple of (additions, removals, updates) counts
    fn diff_dmv1_views(
        self_views: &HashMap<String, Dmv1View>,
        target_views: &HashMap<String, Dmv1View>,
        olap_changes: &mut Vec<OlapChange>,
    ) -> (usize, usize, usize) {
        tracing::info!("Analyzing changes in Views...");
        let mut view_updates = 0;
        let mut view_removals = 0;
        let mut view_additions = 0;

        // Check for updates and removals
        for (id, view) in self_views {
            if let Some(target_view) = target_views.get(id) {
                if view != target_view {
                    tracing::debug!("Dmv1View updated: {} ({})", view.name, id);
                    view_updates += 1;
                    olap_changes.push(OlapChange::Dmv1View(Change::Updated {
                        before: Box::new(view.clone()),
                        after: Box::new(target_view.clone()),
                    }));
                }
            } else {
                tracing::debug!("Dmv1View removed: {} ({})", view.name, id);
                view_removals += 1;
                olap_changes.push(OlapChange::Dmv1View(Change::Removed(Box::new(
                    view.clone(),
                ))));
            }
        }

        // Check for additions
        for (id, view) in target_views {
            if !self_views.contains_key(id) {
                tracing::debug!("Dmv1View added: {} ({})", view.name, id);
                view_additions += 1;
                olap_changes.push(OlapChange::Dmv1View(Change::Added(Box::new(view.clone()))));
            }
        }

        tracing::info!(
            "View changes: {} added, {} removed, {} updated",
            view_additions,
            view_removals,
            view_updates
        );

        (view_additions, view_removals, view_updates)
    }

    /// Compare SQL resources between two infrastructure maps and compute the differences
    ///
    /// This method identifies added, removed, and updated SQL resources by comparing
    /// the source and target SQL resource maps.
    ///
    /// Changes are collected in the provided changes vector with detailed logging
    /// of what has changed.
    ///
    /// Note: MV population detection is no longer done here. Library-generated MVs
    /// are now emitted as structured MaterializedView types, and old SqlResource MVs
    /// are converted by normalize(). Population is handled by diff_materialized_views().
    ///
    /// # Arguments
    /// * `self_sql_resources` - HashMap of source SQL resources to compare from
    /// * `target_sql_resources` - HashMap of target SQL resources to compare against
    /// * `olap_changes` - Mutable vector to collect the identified changes
    fn diff_sql_resources(
        self_sql_resources: &HashMap<String, SqlResource>,
        target_sql_resources: &HashMap<String, SqlResource>,
        olap_changes: &mut Vec<OlapChange>,
    ) {
        tracing::info!(
            "Analyzing SQL resource differences between {} source resources and {} target resources",
            self_sql_resources.len(),
            target_sql_resources.len()
        );

        let mut sql_resource_updates = 0;
        let mut sql_resource_removals = 0;
        let mut sql_resource_additions = 0;

        for (id, sql_resource) in self_sql_resources {
            if let Some(target_sql_resource) = target_sql_resources.get(id) {
                if sql_resource != target_sql_resource {
                    // TODO: if only the teardown code changed, we should not need to execute any changes
                    tracing::debug!("SQL resource '{}' has differences", id);
                    sql_resource_updates += 1;
                    olap_changes.push(OlapChange::SqlResource(Change::Updated {
                        before: Box::new(sql_resource.clone()),
                        after: Box::new(target_sql_resource.clone()),
                    }));
                    // Note: MV population check is no longer needed here.
                    // Library-generated MVs are now emitted as structured MaterializedView types.
                    // Old SqlResource MVs are converted by normalize() to MaterializedView.
                    // Population is handled by diff_materialized_views().
                }
            } else {
                tracing::debug!("SQL resource '{}' removed", id);
                sql_resource_removals += 1;
                olap_changes.push(OlapChange::SqlResource(Change::Removed(Box::new(
                    sql_resource.clone(),
                ))));
            }
        }

        for (id, sql_resource) in target_sql_resources {
            if !self_sql_resources.contains_key(id) {
                tracing::debug!("SQL resource '{}' added", id);
                sql_resource_additions += 1;
                olap_changes.push(OlapChange::SqlResource(Change::Added(Box::new(
                    sql_resource.clone(),
                ))));
                // Note: MV population check is no longer needed here.
                // Library-generated MVs are now emitted as structured MaterializedView types.
                // Old SqlResource MVs are converted by normalize() to MaterializedView.
                // Population is handled by diff_materialized_views().
            }
        }

        tracing::info!(
            "SQL resource changes: {} added, {} removed, {} updated",
            sql_resource_additions,
            sql_resource_removals,
            sql_resource_updates
        );
    }

    /// Compare materialized views between two infrastructure maps and compute the differences
    ///
    /// Uses semantic equivalence checking to avoid false positives from formatting differences,
    /// whitespace changes, or database prefix variations.
    ///
    /// # Arguments
    /// * `self_mvs` - HashMap of source materialized views
    /// * `target_mvs` - HashMap of target materialized views
    /// * `tables` - HashMap of target tables (for checking if source tables are S3Queue/Kafka)
    /// * `is_production` - Whether we're in production mode (population only in dev)
    /// * `default_database` - Default database name for normalization
    /// * `olap_changes` - Mutable vector to collect the identified changes
    #[allow(clippy::too_many_arguments)]
    pub fn diff_materialized_views(
        self_mvs: &HashMap<String, MaterializedView>,
        target_mvs: &HashMap<String, MaterializedView>,
        tables: &HashMap<String, Table>,
        is_production: bool,
        default_database: &str,
        olap_changes: &mut Vec<OlapChange>,
        filtered_changes: &mut Vec<FilteredChange>,
        respect_life_cycle: bool,
    ) {
        use crate::framework::core::infra_reality_checker::{
            is_refresh_schedule_only_change, materialized_views_are_equivalent,
        };

        tracing::info!(
            "Analyzing materialized view differences between {} source MVs and {} target MVs",
            self_mvs.len(),
            target_mvs.len()
        );

        let mut mv_updates = 0;
        let mut mv_removals = 0;
        let mut mv_additions = 0;

        for (id, mv) in self_mvs {
            if let Some(target_mv) = target_mvs.get(id) {
                // Use semantic equivalence check instead of plain !=
                if !materialized_views_are_equivalent(mv, target_mv, default_database) {
                    tracing::debug!("Materialized view '{}' has differences", id);
                    // An MV update is DROP + CREATE in ClickHouse, except a
                    // schedule-only change, which is an in-place MODIFY REFRESH.
                    // Block DROP + CREATE if drop-protected, and any update if
                    // externally managed. Check the AFTER lifecycle (target_mv)
                    // to handle transitions.
                    let modify_only =
                        is_refresh_schedule_only_change(mv, target_mv, default_database);
                    let blocked = target_mv.life_cycle.is_any_modification_protected()
                        || (!modify_only && target_mv.life_cycle.is_drop_protected());
                    if respect_life_cycle && blocked {
                        let operation = if modify_only {
                            "MODIFY REFRESH"
                        } else {
                            "DROP+CREATE"
                        };
                        tracing::warn!(
                            "Blocking update of {:?} materialized view '{}' (update requires {})",
                            target_mv.life_cycle,
                            id,
                            operation
                        );
                        filtered_changes.push(FilteredChange {
                            reason: format!(
                                "MaterializedView '{}' has {:?} lifecycle - UPDATE ({}) blocked",
                                mv.name, target_mv.life_cycle, operation
                            ),
                            change: OlapChange::MaterializedView(Change::Updated {
                                before: Box::new(mv.clone()),
                                after: Box::new(target_mv.clone()),
                            }),
                        });
                    } else {
                        mv_updates += 1;
                        olap_changes.push(OlapChange::MaterializedView(Change::Updated {
                            before: Box::new(mv.clone()),
                            after: Box::new(target_mv.clone()),
                        }));

                        // Check if updated MV needs population (only in dev)
                        // Pass true to populate - updated MVs need their data refreshed
                        Self::check_materialized_view_population(
                            target_mv,
                            tables,
                            true, // should_populate
                            is_production,
                            olap_changes,
                        );
                    }
                }
            } else {
                tracing::debug!("Materialized view '{}' removed", id);
                // Block removal if drop-protected
                if respect_life_cycle && mv.life_cycle.is_drop_protected() {
                    tracing::warn!(
                        "Blocking removal of {:?} materialized view '{}'",
                        mv.life_cycle,
                        id
                    );
                    filtered_changes.push(FilteredChange {
                        reason: format!(
                            "MaterializedView '{}' has {:?} lifecycle - DROP blocked",
                            mv.name, mv.life_cycle
                        ),
                        change: OlapChange::MaterializedView(Change::Removed(Box::new(mv.clone()))),
                    });
                } else {
                    mv_removals += 1;
                    olap_changes.push(OlapChange::MaterializedView(Change::Removed(Box::new(
                        mv.clone(),
                    ))));
                }
            }
        }

        for (id, mv) in target_mvs {
            if !self_mvs.contains_key(id) {
                tracing::debug!("Materialized view '{}' added", id);
                // Block creation if externally managed
                if respect_life_cycle && mv.life_cycle.is_any_modification_protected() {
                    tracing::warn!(
                        "Blocking creation of {:?} materialized view '{}'",
                        mv.life_cycle,
                        id
                    );
                    filtered_changes.push(FilteredChange {
                        reason: format!(
                            "MaterializedView '{}' has {:?} lifecycle - CREATE blocked",
                            mv.name, mv.life_cycle
                        ),
                        change: OlapChange::MaterializedView(Change::Added(Box::new(mv.clone()))),
                    });
                } else {
                    mv_additions += 1;
                    olap_changes.push(OlapChange::MaterializedView(Change::Added(Box::new(
                        mv.clone(),
                    ))));

                    // Check if new MV needs population (only in dev)
                    Self::check_materialized_view_population(
                        mv,
                        tables,
                        true, // should_populate
                        is_production,
                        olap_changes,
                    );
                }
            }
        }

        tracing::info!(
            "Materialized view changes: {} added, {} removed, {} updated",
            mv_additions,
            mv_removals,
            mv_updates
        );
    }

    /// Check if a materialized view needs initial population
    ///
    /// Population is only done in dev mode and when source tables are not S3Queue or Kafka
    /// (since those don't support SELECT queries for backfill).
    fn check_materialized_view_population(
        mv: &MaterializedView,
        tables: &HashMap<String, Table>,
        should_populate: bool,
        is_production: bool,
        olap_changes: &mut Vec<OlapChange>,
    ) {
        use crate::infrastructure::olap::clickhouse::diff_strategy::ClickHouseTableDiffStrategy;

        // A refreshable view fills itself on its schedule; there is nothing to backfill.
        if mv.refresh.is_some() {
            return;
        }

        /// Helper to parse a table reference string (e.g., "`table`" or "`database`.`table`")
        /// and return the database and table names with backticks removed.
        fn parse_table_reference(table_ref: &str) -> (Option<String>, String) {
            let cleaned = table_ref.replace('`', "");
            let parts: Vec<&str> = cleaned.split('.').collect();
            match parts.as_slice() {
                [table] => (None, table.to_string()),
                [database, table] => (Some(database.to_string()), table.to_string()),
                _ => (None, cleaned),
            }
        }

        // Check if any source table is S3Queue or Kafka (which don't support SELECT)
        let has_unpopulatable_source = mv.source_tables.iter().any(|source_table| {
            // Parse the table reference and extract just the table name
            let (_db, table_name) = parse_table_reference(source_table);

            // Search by matching the actual Table.name field
            // This is the most reliable way since table HashMap keys include database and version
            if let Some((_key, table)) = tables.iter().find(|(_, t)| t.name == table_name) {
                return ClickHouseTableDiffStrategy::is_s3queue_table(table)
                    || ClickHouseTableDiffStrategy::is_kafka_table(table);
            }

            false
        });

        // Only populate if requested and in dev mode with supported source tables
        if should_populate && !has_unpopulatable_source && !is_production {
            tracing::info!(
                "Adding population operation for materialized view '{}'",
                mv.name
            );

            olap_changes.push(OlapChange::PopulateMaterializedView {
                view_name: mv.name.clone(),
                target_table: mv.target_table.clone(),
                target_database: mv.target_database.clone(),
                select_statement: mv.select_sql.clone(),
                source_tables: mv.source_tables.clone(),
                should_truncate: true,
            });
        }
    }

    /// Compare views between two infrastructure maps and compute the differences
    ///
    /// Uses semantic equivalence checking to avoid false positives from formatting differences,
    /// whitespace changes, or database prefix variations.
    ///
    /// # Arguments
    /// * `self_views` - HashMap of source views
    /// * `target_views` - HashMap of target views
    /// * `default_database` - Default database name for normalization
    /// * `olap_changes` - Mutable vector to collect the identified changes
    pub fn diff_views(
        self_views: &HashMap<String, View>,
        target_views: &HashMap<String, View>,
        default_database: &str,
        olap_changes: &mut Vec<OlapChange>,
    ) {
        use crate::framework::core::infra_reality_checker::views_are_equivalent;

        tracing::info!(
            "Analyzing custom view differences between {} source views and {} target views",
            self_views.len(),
            target_views.len()
        );

        let mut view_updates = 0;
        let mut view_removals = 0;
        let mut view_additions = 0;

        for (id, view) in self_views {
            if let Some(target_view) = target_views.get(id) {
                // Use semantic equivalence check instead of plain !=
                if !views_are_equivalent(view, target_view, default_database) {
                    tracing::debug!("Custom view '{}' has differences", id);
                    view_updates += 1;
                    olap_changes.push(OlapChange::View(Change::Updated {
                        before: Box::new(view.clone()),
                        after: Box::new(target_view.clone()),
                    }));
                }
            } else {
                tracing::debug!("Custom view '{}' removed", id);
                view_removals += 1;
                olap_changes.push(OlapChange::View(Change::Removed(Box::new(view.clone()))));
            }
        }

        for (id, view) in target_views {
            if !self_views.contains_key(id) {
                tracing::debug!("Custom view '{}' added", id);
                view_additions += 1;
                olap_changes.push(OlapChange::View(Change::Added(Box::new(view.clone()))));
            }
        }

        tracing::info!(
            "Custom view changes: {} added, {} removed, {} updated",
            view_additions,
            view_removals,
            view_updates
        );
    }

    /// Compare row policies between two infrastructure maps and compute differences.
    pub fn diff_select_row_policies(
        self_policies: &HashMap<String, SelectRowPolicy>,
        target_policies: &HashMap<String, SelectRowPolicy>,
        olap_changes: &mut Vec<OlapChange>,
    ) {
        for (id, policy) in self_policies {
            if let Some(target_policy) = target_policies.get(id) {
                let mut a = policy.clone();
                let mut b = target_policy.clone();
                a.tables.sort();
                b.tables.sort();
                if a != b {
                    tracing::debug!("Row policy '{}' has differences", id);
                    olap_changes.push(OlapChange::SelectRowPolicy(Change::Updated {
                        before: Box::new(policy.clone()),
                        after: Box::new(target_policy.clone()),
                    }));
                }
            } else {
                tracing::debug!("Row policy '{}' removed", id);
                olap_changes.push(OlapChange::SelectRowPolicy(Change::Removed(Box::new(
                    policy.clone(),
                ))));
            }
        }

        for (id, policy) in target_policies {
            if !self_policies.contains_key(id) {
                tracing::debug!("Row policy '{}' added", id);
                olap_changes.push(OlapChange::SelectRowPolicy(Change::Added(Box::new(
                    policy.clone(),
                ))));
            }
        }
    }

    /// Compare tables between two infrastructure maps and compute the differences
    ///
    /// This method identifies added, removed, and updated tables by comparing
    /// the source and target table maps. For updated tables, it performs a detailed
    /// analysis of column-level changes and uses the provided strategy to determine
    /// the appropriate operations based on database capabilities.
    ///
    /// Changes are collected in the provided changes vector with detailed logging
    /// of what has changed.
    ///
    /// # Arguments
    /// * `self_tables` - HashMap of source tables to compare from
    /// * `target_tables` - HashMap of target tables to compare against
    /// * `olap_changes` - Mutable vector to collect the identified changes
    /// * `filtered_changes` - Mutable vector to collect changes blocked by lifecycle policies
    /// * `strategy` - Strategy for handling database-specific table diffing logic
    /// * `default_database` - The configured default database name
    /// * `ignore_ops` - Operations to ignore during comparison (e.g., ModifyPartitionBy)
    #[allow(clippy::too_many_arguments)]
    fn diff_tables_with_strategy(
        self_tables: &HashMap<String, Table>,
        target_tables: &HashMap<String, Table>,
        olap_changes: &mut Vec<OlapChange>,
        filtered_changes: &mut Vec<FilteredChange>,
        strategy: &dyn TableDiffStrategy,
        respect_life_cycle: bool,
        default_database: &str,
        ignore_ops: &[crate::infrastructure::olap::clickhouse::IgnorableOperation],
    ) {
        tracing::info!(
            "Analyzing table differences between {} source tables and {} target tables",
            self_tables.len(),
            target_tables.len()
        );

        // Normalize tables for comparison if ignore_ops is provided
        let (normalized_self, normalized_target) = if !ignore_ops.is_empty() {
            tracing::info!(
                "Normalizing tables before comparison. Ignore list: {:?}",
                ignore_ops
            );
            let normalized_self: HashMap<String, Table> = self_tables
                .iter()
                .map(|(name, table)| {
                    (
                        name.clone(),
                        crate::infrastructure::olap::clickhouse::normalize_table_for_diff(
                            table, ignore_ops,
                        ),
                    )
                })
                .collect();
            let normalized_target: HashMap<String, Table> = target_tables
                .iter()
                .map(|(name, table)| {
                    (
                        name.clone(),
                        crate::infrastructure::olap::clickhouse::normalize_table_for_diff(
                            table, ignore_ops,
                        ),
                    )
                })
                .collect();
            (normalized_self, normalized_target)
        } else {
            (self_tables.clone(), target_tables.clone())
        };

        let mut table_updates = 0;
        let mut table_removals = 0;
        let mut table_additions = 0;

        // Use normalized tables for comparison, but original tables for changes
        // Iterate over key-value pairs to preserve the HashMap key for lookups
        for (key, normalized_table) in normalized_self.iter() {
            // self_tables can be from remote where the keys are IDs with another database prefix
            // but they are then the default database,
            //   the `database` field is None and we build the ID ourselves
            if let Some(normalized_target) =
                normalized_target.get(&normalized_table.id(default_database))
            {
                if !tables_equal_ignore_metadata(normalized_table, normalized_target) {
                    // Get original tables for use in changes using the HashMap key
                    // not the computed ID, since remote keys may differ from computed IDs
                    let table = self_tables
                        .get(key)
                        .expect("normalized_self and self_tables should have same keys");
                    let target_table = target_tables
                        .get(&normalized_target.id(default_database))
                        .expect("normalized_target exists, so target_table should too");

                    // Respect lifecycle: ExternallyManaged tables are never modified
                    if target_table.life_cycle == LifeCycle::ExternallyManaged && respect_life_cycle
                    {
                        tracing::debug!(
                            "Table '{}' has changes but is externally managed - skipping update",
                            table.name
                        );
                        // Record the blocked update in filtered_changes for user visibility
                        let column_changes =
                            compute_table_columns_diff(table, target_table, ignore_ops);
                        let order_by_change = OrderByChange {
                            before: table.order_by.clone(),
                            after: target_table.order_by.clone(),
                        };
                        let partition_by_change = PartitionByChange {
                            before: normalized_table.partition_by.clone(),
                            after: normalized_target.partition_by.clone(),
                        };
                        filtered_changes.push(FilteredChange {
                            change: OlapChange::Table(TableChange::Updated {
                                name: table.name.clone(),
                                column_changes,
                                order_by_change,
                                partition_by_change,
                                before: table.clone(),
                                after: target_table.clone(),
                            }),
                            reason: format!(
                                "Table '{}' has ExternallyManaged lifecycle - update blocked",
                                table.display_name()
                            ),
                        });
                    } else {
                        // Compute the basic diff components
                        let column_changes =
                            compute_table_columns_diff(table, target_table, ignore_ops);

                        // Compute PARTITION BY changes from normalized tables to respect ignore_ops
                        // Using normalized tables ensures that ignored operations don't incorrectly
                        // trigger drop+create when only non-ignored changes exist
                        let partition_by_changed =
                            normalized_table.partition_by != normalized_target.partition_by;
                        let partition_by_change = PartitionByChange {
                            before: normalized_table.partition_by.clone(),
                            after: normalized_target.partition_by.clone(),
                        };
                        let order_by_changed = !table.order_by_equals(target_table);

                        // Detect engine change (e.g., MergeTree -> ReplacingMergeTree)
                        let engine_changed = table.engine != target_table.engine;

                        // Note: We intentionally do NOT check for cluster_name changes here.
                        // cluster_name is a deployment directive (how to run DDL), not a schema property.
                        // The inframap will be updated with the new cluster_name value, and future DDL
                        // operations will use it, but changing cluster_name doesn't trigger operations.

                        let order_by_change = if order_by_changed {
                            OrderByChange {
                                before: table.order_by.clone(),
                                after: target_table.order_by.clone(),
                            }
                        } else {
                            OrderByChange {
                                before: OrderBy::Fields(vec![]),
                                after: OrderBy::Fields(vec![]),
                            }
                        };

                        // Detect index changes (secondary/data-skipping indexes)
                        let indexes_changed = table.indexes != target_table.indexes;

                        // Detect projection changes
                        let projections_changed = table.projections != target_table.projections;

                        // Detect and emit table-level TTL changes
                        // Use normalized comparison to avoid false positives from ClickHouse's TTL normalization
                        if !ttl_expressions_are_equivalent(
                            &normalized_table.table_ttl_setting,
                            &normalized_target.table_ttl_setting,
                        ) {
                            tracing::debug!(
                                "Table '{}' has table-level TTL change: {:?} -> {:?}",
                                table.name,
                                table.table_ttl_setting,
                                target_table.table_ttl_setting
                            );
                            olap_changes.push(OlapChange::Table(TableChange::TtlChanged {
                                name: table.name.clone(),
                                before: table.table_ttl_setting.clone(),
                                after: target_table.table_ttl_setting.clone(),
                                table: target_table.clone(),
                            }));
                            table_updates += 1;
                        }

                        // Column-level TTL changes are handled as regular column modifications
                        // since ClickHouse requires the full column definition when modifying TTL

                        let table_settings_changed =
                            table.table_settings != target_table.table_settings;

                        // Only process changes if there are actual differences to report
                        // Note: cluster_name changes are intentionally excluded - they don't trigger operations
                        if !column_changes.is_empty()
                            || order_by_changed
                            || partition_by_changed
                            || engine_changed
                            || indexes_changed
                            || projections_changed
                            || table_settings_changed
                        {
                            // Use the strategy to determine the appropriate changes
                            let strategy_changes = strategy.diff_table_update(
                                table,
                                target_table,
                                column_changes,
                                order_by_change,
                                partition_by_change,
                                default_database,
                            );

                            // Apply lifecycle filtering to respect lifecycle constraints
                            // This handles both:
                            // 1. Strategies that convert updates to drop+create (blocks both Removed AND Added for protected tables)
                            // 2. Strategies that return Updated (filters out column removals for DeletionProtected tables)
                            let applied_changes: Vec<OlapChange> = if respect_life_cycle {
                                let filter_result = lifecycle_filter::apply_lifecycle_filter(
                                    strategy_changes,
                                    target_table,
                                    default_database,
                                );
                                filtered_changes.extend(filter_result.filtered);
                                filter_result.applied
                            } else {
                                strategy_changes
                            };

                            // Only count as a table update if the strategy returned actual operations
                            if !applied_changes.is_empty() {
                                table_updates += 1;
                                olap_changes.extend(applied_changes);
                            }
                        }
                    }
                }
            } else {
                // Get original table for removal using the HashMap key
                let table = self_tables
                    .get(key)
                    .expect("normalized_self and self_tables should have same keys");
                // Respect lifecycle: DeletionProtected and ExternallyManaged tables are never removed
                match (table.life_cycle, respect_life_cycle) {
                    (LifeCycle::FullyManaged, _) | (_, false) => {
                        tracing::debug!("Table '{}' removed", table.name);
                        table_removals += 1;
                        olap_changes.push(OlapChange::Table(TableChange::Removed(table.clone())));
                    }
                    (LifeCycle::DeletionProtected, true) => {
                        tracing::debug!(
                            "Table '{}' marked for removal but is deletion-protected - skipping removal",
                            table.display_name()
                        );
                        filtered_changes.push(FilteredChange {
                            change: OlapChange::Table(TableChange::Removed(table.clone())),
                            reason: format!(
                                "Table '{}' has DeletionProtected lifecycle - removal blocked",
                                table.display_name()
                            ),
                        });
                    }
                    (LifeCycle::ExternallyManaged, true) => {
                        tracing::debug!(
                            "Table '{}' marked for removal but is externally managed - skipping removal",
                            table.display_name()
                        );
                        filtered_changes.push(FilteredChange {
                            change: OlapChange::Table(TableChange::Removed(table.clone())),
                            reason: format!(
                                "Table '{}' has ExternallyManaged lifecycle - removal blocked",
                                table.display_name()
                            ),
                        });
                    }
                }
            }
        }

        // Check for additions using normalized tables for comparison, but add original tables
        for table in target_tables.values() {
            if find_table_from_infra_map(table, &normalized_self, default_database).is_none() {
                // Respect lifecycle: ExternallyManaged tables are never added automatically
                if table.life_cycle == LifeCycle::ExternallyManaged && respect_life_cycle {
                    tracing::debug!(
                        "Table '{}' marked for addition but is externally managed - skipping addition",
                        table.name
                    );
                    // Record the blocked addition in filtered_changes for user visibility
                    filtered_changes.push(FilteredChange {
                        change: OlapChange::Table(TableChange::Added(table.clone())),
                        reason: format!(
                            "Table '{}' has ExternallyManaged lifecycle - addition blocked",
                            table.display_name()
                        ),
                    });
                } else {
                    tracing::debug!(
                        "Table '{}' added with {} columns",
                        table.name,
                        table.columns.len()
                    );
                    for col in &table.columns {
                        tracing::trace!("  - Column: {} ({})", col.name, col.data_type);
                    }
                    table_additions += 1;
                    olap_changes.push(OlapChange::Table(TableChange::Added(table.clone())));
                }
            }
        }

        tracing::info!(
            "Table changes: {} added, {} removed, {} updated",
            table_additions,
            table_removals,
            table_updates
        );
    }

    // TODO: this function is only used for single-table `HashMap`s in check_reality
    // we should clean up the interface
    /// Compare tables between two infrastructure maps and compute the differences
    ///
    /// This is a backward-compatible version that uses the default table diff strategy.
    /// For database-specific behavior, use `diff_tables_with_strategy` instead.
    ///
    /// # Arguments
    /// * `self_tables` - HashMap of source tables to compare from
    /// * `target_tables` - HashMap of target tables to compare against
    /// * `olap_changes` - Mutable vector to collect the identified changes
    /// * `default_database` - The configured default database name
    pub fn diff_tables(
        self_tables: &HashMap<String, Table>,
        target_tables: &HashMap<String, Table>,
        olap_changes: &mut Vec<OlapChange>,
        respect_life_cycle: bool,
        default_database: &str,
    ) {
        let default_strategy = DefaultTableDiffStrategy;
        // Dummy filtered object to call the function
        // unused, see TODO note above
        let mut filtered = Vec::new();
        Self::diff_tables_with_strategy(
            self_tables,
            target_tables,
            olap_changes,
            &mut filtered,
            &default_strategy,
            respect_life_cycle,
            default_database,
            &[], // No ignore operations for backward compatibility
        );
    }

    /// Simple table comparison for backward compatibility
    ///
    /// Returns None if tables are identical, Some(TableChange) if they differ.
    /// This is a simplified version of the old diff_table method for use in
    /// places that just need to check if two tables are the same.
    ///
    /// # Arguments
    /// * `table` - The first table to compare
    /// * `target_table` - The second table to compare
    ///
    /// # Returns
    /// * `Option<TableChange>` - None if identical, Some(change) if different
    pub fn simple_table_diff(table: &Table, target_table: &Table) -> Option<TableChange> {
        if table == target_table {
            return None;
        }

        let column_changes = compute_table_columns_diff(table, target_table, &[]);
        let order_by_changed = !table.order_by_equals(target_table);

        let order_by_change = if order_by_changed {
            OrderByChange {
                before: table.order_by.clone(),
                after: target_table.order_by.clone(),
            }
        } else {
            OrderByChange {
                before: OrderBy::Fields(vec![]),
                after: OrderBy::Fields(vec![]),
            }
        };

        let partition_by_changed = table.partition_by != target_table.partition_by;
        let partition_by_change = PartitionByChange {
            before: table.partition_by.clone(),
            after: target_table.partition_by.clone(),
        };

        // Only return changes if there are actual differences to report
        // Detect index changes
        let indexes_changed = table.indexes != target_table.indexes;

        // Detect table-level TTL changes - use normalized comparison
        let ttl_changed = !ttl_expressions_are_equivalent(
            &table.table_ttl_setting,
            &target_table.table_ttl_setting,
        );

        if !column_changes.is_empty()
            || order_by_changed
            || partition_by_changed
            || indexes_changed
            || ttl_changed
        {
            Some(TableChange::Updated {
                name: table.name.clone(),
                column_changes,
                order_by_change,
                partition_by_change,
                before: table.clone(),
                after: target_table.clone(),
            })
        } else {
            None
        }
    }

    /// Simple table comparison with lifecycle-aware filtering for backward compatibility
    ///
    /// This method replicates the old diff_table_with_lifecycle behavior for tests.
    /// For DeletionProtected tables, it filters out destructive changes like column removals.
    ///
    /// # Arguments
    /// * `table` - The first table to compare
    /// * `target_table` - The second table to compare
    ///
    /// # Returns
    /// * `Option<TableChange>` - None if identical, Some(change) if different
    #[cfg(test)]
    fn simple_table_diff_with_lifecycle(
        table: &Table,
        target_table: &Table,
    ) -> Option<TableChange> {
        if table == target_table {
            return None;
        }

        let mut column_changes = compute_table_columns_diff(table, target_table, &[]);

        // For DeletionProtected tables, filter out destructive column changes
        if target_table.life_cycle == LifeCycle::DeletionProtected {
            let original_len = column_changes.len();
            column_changes.retain(|change| match change {
                ColumnChange::Removed(_) => {
                    tracing::debug!(
                        "Filtering out column removal for deletion-protected table '{}'",
                        table.name
                    );
                    false // Remove destructive column removals
                }
                ColumnChange::Added { .. } => true, // Allow additive changes
                ColumnChange::Updated { .. } => true, // Allow column updates
            });

            if original_len != column_changes.len() {
                tracing::info!(
                    "Filtered {} destructive column changes for deletion-protected table '{}'",
                    original_len - column_changes.len(),
                    table.name
                );
            }
        }

        let order_by_changed = !table.order_by_equals(target_table);

        let order_by_change = if order_by_changed {
            OrderByChange {
                before: table.order_by.clone(),
                after: target_table.order_by.clone(),
            }
        } else {
            OrderByChange {
                before: OrderBy::Fields(vec![]),
                after: OrderBy::Fields(vec![]),
            }
        };

        let partition_by_changed = table.partition_by != target_table.partition_by;
        let partition_by_change = PartitionByChange {
            before: table.partition_by.clone(),
            after: target_table.partition_by.clone(),
        };

        // Detect index changes
        let indexes_changed = table.indexes != target_table.indexes;

        // Detect table-level TTL changes - use normalized comparison
        let ttl_changed = !ttl_expressions_are_equivalent(
            &table.table_ttl_setting,
            &target_table.table_ttl_setting,
        );

        // Only return changes if there are actual differences to report
        if !column_changes.is_empty()
            || order_by_changed
            || partition_by_changed
            || indexes_changed
            || ttl_changed
        {
            Some(TableChange::Updated {
                name: table.name.clone(),
                column_changes,
                order_by_change,
                partition_by_change,
                before: table.clone(),
                after: target_table.clone(),
            })
        } else {
            None
        }
    }

    /// Serializes the infrastructure map to JSON and saves it to a file
    ///
    /// # Arguments
    /// * `path` - The path where the JSON file should be saved
    ///
    /// # Returns
    /// A Result indicating success or an IO error
    pub fn save_to_json(&self, path: &Path) -> Result<(), std::io::Error> {
        let json = serde_json::to_string(self)?;
        fs::write(path, json)
    }

    /// Loads an infrastructure map from a JSON file
    ///
    /// Canonicalizes tables to handle backward compatibility with JSON files
    /// created by older CLI versions (e.g., Docker images built before canonicalization).
    ///
    /// # Arguments
    /// * `path` - The path to the JSON file
    ///
    /// # Returns
    /// A Result containing either the loaded map or an IO error
    pub fn load_from_json(path: &Path) -> Result<Self, std::io::Error> {
        let json = fs::read_to_string(path)?;
        let infra_map: InfrastructureMap = serde_json::from_str(&json)?;
        Ok(infra_map.canonicalize_tables())
    }

    /// Resolves runtime environment variables for engine credentials and table settings.
    ///
    /// Must be called at runtime (dev/prod mode) rather than build time to avoid
    /// baking credentials into Docker images.
    pub fn resolve_runtime_credentials_from_env(&mut self) -> Result<(), String> {
        use crate::infrastructure::olap::clickhouse::queries::ClickhouseEngine;
        use crate::utilities::secrets::resolve_optional_runtime_env;

        for table in self.tables.values_mut() {
            let mut should_recalc_hash = false;

            // Helper closure to resolve AWS credentials for S3-based engines
            let resolve_aws_credentials = |access_key: &mut Option<String>,
                                           secret_key: &mut Option<String>,
                                           engine_name: &str|
             -> Result<(), String> {
                let resolved_access_key = resolve_optional_runtime_env(access_key).map_err(
                    |e| {
                        format!(
                            "Failed to resolve runtime environment variable for table '{}' field 'awsAccessKeyId': {}",
                            table.name, e
                        )
                    },
                )?;

                let resolved_secret_key = resolve_optional_runtime_env(secret_key).map_err(
                    |e| {
                        format!(
                            "Failed to resolve runtime environment variable for table '{}' field 'awsSecretAccessKey': {}",
                            table.name, e
                        )
                    },
                )?;

                *access_key = resolved_access_key;
                *secret_key = resolved_secret_key;

                tracing::debug!(
                    "Resolved {} credentials for table '{}' at runtime",
                    engine_name,
                    table.name
                );

                Ok(())
            };

            match &mut table.engine {
                ClickhouseEngine::S3Queue {
                    aws_access_key_id,
                    aws_secret_access_key,
                    ..
                } => {
                    resolve_aws_credentials(aws_access_key_id, aws_secret_access_key, "S3Queue")?;
                    should_recalc_hash = true;
                }
                ClickhouseEngine::S3 {
                    aws_access_key_id,
                    aws_secret_access_key,
                    ..
                } => {
                    resolve_aws_credentials(aws_access_key_id, aws_secret_access_key, "S3")?;
                    should_recalc_hash = true;
                }
                ClickhouseEngine::IcebergS3 {
                    aws_access_key_id,
                    aws_secret_access_key,
                    ..
                } => {
                    resolve_aws_credentials(aws_access_key_id, aws_secret_access_key, "IcebergS3")?;
                    should_recalc_hash = true;
                }
                _ => {
                    // No credentials to resolve for other engine types
                    // Kafka credentials are now in table_settings, not engine config
                }
            }

            // Recalculate engine_params_hash after resolving credentials
            if should_recalc_hash {
                table.engine_params_hash = Some(table.engine.non_alterable_params_hash());
                tracing::debug!(
                    "Recalculated engine_params_hash for table '{}' after credential resolution",
                    table.name
                );
            }

            // Resolve runtime environment variables in table_settings (e.g., Kafka security settings)
            let mut settings_changed = false;
            if let Some(ref mut settings) = table.table_settings {
                for (key, value) in settings.iter_mut() {
                    let resolved_value = resolve_optional_runtime_env(&Some(value.clone()))
                        .map_err(|e| {
                            format!(
                                "Failed to resolve runtime environment variable for table '{}' setting '{}': {}",
                                table.name, key, e
                            )
                        })?;

                    if let Some(new_value) = resolved_value {
                        if new_value != *value {
                            *value = new_value;
                            settings_changed = true;
                            tracing::debug!(
                                "Resolved setting '{}' for table '{}' from runtime environment",
                                key,
                                table.name
                            );
                        }
                    }
                }
            }

            // Recalculate table_settings_hash after resolving credentials (same as engine_params_hash)
            if settings_changed {
                table.table_settings_hash = table.compute_table_settings_hash();
                tracing::debug!(
                    "Recalculated table_settings_hash for table '{}' after credential resolution",
                    table.name
                );
            }
        }

        Ok(())
    }

    /// Converts the infrastructure map to its protocol buffer representation
    ///
    /// This creates a complete protocol buffer representation of the map
    /// for serialization and transport.
    ///
    /// # Returns
    /// A protocol buffer representation of the infrastructure map
    pub fn to_proto(&self) -> ProtoInfrastructureMap {
        ProtoInfrastructureMap {
            default_database: self.default_database.clone(),
            tables: self
                .tables
                .iter()
                .map(|(k, v)| (k.clone(), v.to_proto()))
                .collect(),
            dmv1_views: self
                .dmv1_views
                .iter()
                .map(|(k, v)| (k.clone(), v.to_proto()))
                .collect(),
            // Still here for reverse compatibility
            initial_data_loads: HashMap::new(),
            sql_resources: self
                .sql_resources
                .iter()
                .map(|(k, v)| (k.clone(), v.to_proto()))
                .collect(),
            materialized_views: self
                .materialized_views
                .iter()
                .map(|(k, v)| (k.clone(), v.to_proto()))
                .collect(),
            views: self
                .views
                .iter()
                .map(|(k, v)| (k.clone(), v.to_proto()))
                .collect(),
            select_row_policies: self
                .select_row_policies
                .iter()
                .map(|(k, v)| {
                    (
                        k.clone(),
                        crate::proto::infrastructure_map::SelectRowPolicy {
                            name: v.name.clone(),
                            tables: v
                                .tables
                                .iter()
                                .map(|t| crate::proto::infrastructure_map::TableReference {
                                    database: t.database.clone(),
                                    table: t.name.clone(),
                                    special_fields: Default::default(),
                                })
                                .collect(),
                            column: v.column.clone(),
                            claim: v.claim.clone(),
                            special_fields: Default::default(),
                        },
                    )
                })
                .collect(),
            moose_version: self.moose_version.clone().unwrap_or_default(),
            data_model_version: self.data_model_version,
            special_fields: Default::default(),
        }
    }

    /// Serializes the infrastructure map to protocol buffer bytes
    ///
    /// # Returns
    /// A byte vector containing the serialized map
    pub fn to_proto_bytes(&self) -> Vec<u8> {
        self.to_proto().write_to_bytes().unwrap()
    }

    /// Creates an infrastructure map from its protocol buffer representation
    ///
    /// # Arguments
    /// * `bytes` - The byte vector containing the serialized map
    ///
    /// # Returns
    /// A Result containing either the deserialized map or a proto error
    pub fn from_proto(bytes: Vec<u8>) -> Result<Self, InfraMapProtoError> {
        let proto = ProtoInfrastructureMap::parse_from_bytes(&bytes)?;
        let default_database = proto.default_database.clone();

        // Load sql_resources first, then migrate any that are MVs/Views to new format
        let all_sql_resources: HashMap<String, SqlResource> = proto
            .sql_resources
            .into_iter()
            .map(|(k, v)| (k, SqlResource::from_proto(v)))
            .collect();

        // Load existing materialized_views and views from proto
        let mut materialized_views: HashMap<String, MaterializedView> = proto
            .materialized_views
            .into_iter()
            .map(|(k, v)| (k, MaterializedView::from_proto(v)))
            .collect();

        let mut views: HashMap<String, View> = proto
            .views
            .into_iter()
            .map(|(k, v)| (k, View::from_proto(v)))
            .collect();

        // Migrate old SqlResources that are actually MVs or Views to new format
        // Keep track of which ones we migrate so we can remove them from sql_resources
        let mut migrated_keys = std::collections::HashSet::new();

        for (key, sql_resource) in &all_sql_resources {
            // Skip if already in new format maps (shouldn't happen but be safe)
            if materialized_views.contains_key(&sql_resource.name)
                || views.contains_key(&sql_resource.name)
            {
                continue;
            }

            // Try to migrate to MaterializedView
            if let Some(mv) = Self::try_migrate_sql_resource_to_mv(sql_resource, &default_database)
            {
                tracing::debug!(
                    "Migrating SqlResource '{}' to MaterializedView format",
                    sql_resource.name
                );
                materialized_views.insert(mv.name.clone(), mv);
                migrated_keys.insert(key.clone());
                continue;
            }

            // Try to migrate to View
            if let Some(view) =
                Self::try_migrate_sql_resource_to_view(sql_resource, &default_database)
            {
                tracing::debug!(
                    "Migrating SqlResource '{}' to View format",
                    sql_resource.name
                );
                views.insert(view.name.clone(), view);
                migrated_keys.insert(key.clone());
            }
        }

        // Remove migrated resources from sql_resources
        let sql_resources: HashMap<String, SqlResource> = all_sql_resources
            .into_iter()
            .filter(|(k, _)| !migrated_keys.contains(k))
            .collect();

        if !migrated_keys.is_empty() {
            tracing::info!(
                "Migrated {} SqlResources to structured MV/View format",
                migrated_keys.len()
            );
        }

        Ok(InfrastructureMap {
            default_database,
            tables: proto
                .tables
                .into_iter()
                .map(|(k, v)| (k, Table::from_proto(v)))
                .collect(),
            dmv1_views: proto
                .dmv1_views
                .into_iter()
                .map(|(k, v)| (k, Dmv1View::from_proto(v)))
                .collect(),
            sql_resources,
            materialized_views,
            views,
            select_row_policies: proto
                .select_row_policies
                .into_iter()
                .map(|(k, v)| {
                    (
                        k,
                        SelectRowPolicy {
                            name: v.name,
                            tables: v
                                .tables
                                .into_iter()
                                .map(|t| TableReference {
                                    name: t.table,
                                    database: t.database,
                                })
                                .collect(),
                            column: v.column,
                            claim: v.claim,
                        },
                    )
                })
                .collect(),
            moose_version: if proto.moose_version.is_empty() {
                None // Backward compat: empty string = not set
            } else {
                Some(proto.moose_version)
            },
            data_model_version: proto.data_model_version,
        })
    }

    /// Attempts to migrate a SqlResource to a MaterializedView.
    /// Returns None if the SqlResource is not a library-generated materialized view.
    pub fn try_migrate_sql_resource_to_mv(
        sql_resource: &SqlResource,
        default_database: &str,
    ) -> Option<MaterializedView> {
        use crate::infrastructure::olap::clickhouse::sql_parser::parse_create_materialized_view;

        // Must have exactly one setup and one teardown statement
        if sql_resource.setup.len() != 1 || sql_resource.teardown.len() != 1 {
            return None;
        }

        let setup_sql = sql_resource.setup.first()?;
        let teardown_sql = sql_resource.teardown.first()?;

        // Check teardown matches the library pattern
        if !teardown_sql.starts_with("DROP VIEW IF EXISTS") {
            return None;
        }

        // Check setup matches the library MV pattern
        if !setup_sql.starts_with("CREATE MATERIALIZED VIEW IF NOT EXISTS") {
            return None;
        }
        if !setup_sql.contains(" TO ") {
            return None;
        }

        // Parse the CREATE MATERIALIZED VIEW statement. When sqlparser rejects the
        // SELECT (tuple element access, `JOIN … AS p FINAL`), read the header from
        // the text instead: otherwise a view read back from the server is never
        // recognised, and every plan re-emits a no-op CREATE.
        let parsed = match parse_create_materialized_view(setup_sql) {
            Ok(parsed) => parsed,
            Err(e) => {
                tracing::debug!(
                    "sqlparser rejected materialized view '{}' ({}); reading its header from text",
                    sql_resource.name,
                    e
                );
                Self::materialized_view_statement_from_text(
                    &sql_resource.name,
                    setup_sql,
                    default_database,
                )?
            }
        };

        // Convert source tables to unqualified names for consistency
        let source_tables: Vec<String> = parsed
            .source_tables
            .iter()
            .map(|t| t.table.clone())
            .collect();

        // Migrate source_file to metadata.source.file
        let metadata =
            sql_resource
                .source_file
                .as_ref()
                .map(|file| super::infrastructure::table::Metadata {
                    description: None,
                    source: Some(super::infrastructure::table::SourceLocation {
                        file: file.clone(),
                    }),
                });

        Some(MaterializedView {
            name: sql_resource.name.clone(),
            database: Some(default_database.to_string()),
            select_sql: parsed.select_statement,
            source_tables,
            target_table: parsed.target_table,
            target_database: parsed.target_database,
            metadata,
            life_cycle: crate::framework::core::partial_infrastructure_map::LifeCycle::FullyManaged,
            refresh: parsed.refresh,
        })
    }

    /// Reads a library-shaped `CREATE MATERIALIZED VIEW … TO target AS select`
    /// without sqlparser: the refresh clause, the `TO` target and the raw SELECT
    /// text, with source tables found by the regex fallback. Target names are
    /// read as the parse path reads them (backticks stripped, split at the last
    /// dot), so equivalence with code-side views is unaffected.
    fn materialized_view_statement_from_text(
        view_name: &str,
        setup_sql: &str,
        default_database: &str,
    ) -> Option<crate::infrastructure::olap::clickhouse::sql_parser::MaterializedViewStatement>
    {
        use super::infrastructure::refresh::{
            split_materialized_view_target, split_refresh_clause,
        };
        use crate::infrastructure::olap::clickhouse::sql_parser::{
            extract_source_tables_from_query_regex, split_qualified_name, MaterializedViewStatement,
        };

        let (stripped, refresh) = split_refresh_clause(setup_sql);
        let (target, select_sql) = split_materialized_view_target(&stripped)?;
        let (target_database, target_table) = split_qualified_name(&target.replace('`', ""));

        let mut source_tables = Vec::new();
        for table in extract_source_tables_from_query_regex(select_sql, default_database).ok()? {
            if !source_tables.contains(&table) {
                source_tables.push(table);
            }
        }

        Some(MaterializedViewStatement {
            view_name: view_name.to_string(),
            target_database,
            target_table,
            select_statement: select_sql.to_string(),
            source_tables,
            if_not_exists: true,
            populate: false,
            refresh,
        })
    }

    /// Attempts to migrate a SqlResource to a View.
    /// Returns None if the SqlResource is not a library-generated custom view.
    pub fn try_migrate_sql_resource_to_view(
        sql_resource: &SqlResource,
        default_database: &str,
    ) -> Option<View> {
        use crate::infrastructure::olap::clickhouse::sql_parser::{
            extract_source_tables_from_query, extract_source_tables_from_query_regex,
        };

        // Must have exactly one setup and one teardown statement
        if sql_resource.setup.len() != 1 || sql_resource.teardown.len() != 1 {
            return None;
        }

        let setup_sql = sql_resource.setup.first()?;
        let teardown_sql = sql_resource.teardown.first()?;

        // Check teardown matches the library pattern
        if !teardown_sql.starts_with("DROP VIEW IF EXISTS") {
            return None;
        }

        // Check setup matches the library View pattern (not MV)
        if !setup_sql.starts_with("CREATE VIEW IF NOT EXISTS") {
            return None;
        }

        // Extract the SELECT part after AS
        let upper = setup_sql.to_uppercase();
        let as_pos = upper.find(" AS ")?;
        let select_sql = setup_sql[(as_pos + 4)..].trim().to_string();

        // Extract source tables (use unqualified names for consistency)
        // Try AST parser first (same approach as MaterializedView migration),
        // fall back to regex if it fails on ClickHouse-specific syntax
        let source_tables: Vec<String> = match extract_source_tables_from_query(&select_sql) {
            Ok(tables) => tables.iter().map(|t| t.table.clone()).collect(),
            Err(e) => {
                tracing::debug!(
                    "AST parser failed to extract source tables from view '{}' SELECT query: {}. \
                     Falling back to regex parser.",
                    sql_resource.name,
                    e
                );
                match extract_source_tables_from_query_regex(&select_sql, default_database) {
                    Ok(tables) => tables.iter().map(|t| t.table.clone()).collect(),
                    Err(e) => {
                        tracing::debug!(
                            "Regex parser also failed to extract source tables from view '{}' SELECT query: {}. \
                             Source table dependency tracking may be incomplete.",
                            sql_resource.name,
                            e
                        );
                        Vec::new()
                    }
                }
            }
        };

        // Migrate source_file to metadata.source.file
        let metadata =
            sql_resource
                .source_file
                .as_ref()
                .map(|file| super::infrastructure::table::Metadata {
                    description: None,
                    source: Some(super::infrastructure::table::SourceLocation {
                        file: file.clone(),
                    }),
                });

        Some(View {
            name: sql_resource.name.clone(),
            database: Some(default_database.to_string()),
            select_sql,
            source_tables,
            metadata,
        })
    }

    /// Adds a table to the infrastructure map
    ///
    /// # Arguments
    /// * `table` - The table to add
    pub fn add_table(&mut self, table: Table) {
        self.tables.insert(table.id(&self.default_database), table);
    }

    /// Finds a table by name
    ///
    /// # Arguments
    /// * `name` - The name of the table to find
    ///
    /// # Returns
    /// An Option containing a reference to the table if found
    pub fn find_table_by_name(&self, name: &str) -> Option<&Table> {
        self.tables.values().find(|table| table.name == name)
    }

    /// Returns EXTERNALLY_MANAGED tables that support SELECT operations
    ///
    /// Filters tables to find those marked as EXTERNALLY_MANAGED and have engines
    /// that support SELECT queries (excludes Kafka, S3Queue which are write-only).
    /// Useful for operations like mirroring, seeding, and creating local copies.
    pub fn get_mirrorable_external_tables(&self) -> Vec<&Table> {
        let mut tables: Vec<&Table> = self
            .tables
            .values()
            .filter(|t| t.life_cycle == LifeCycle::ExternallyManaged)
            .filter(|t| t.engine.supports_select())
            .collect();
        tables.sort_by_key(|t| &t.name);
        tables
    }

    /// Masks sensitive credentials before exporting to JSON migration files.
    pub fn mask_credentials_for_json_export(mut self) -> Self {
        for table in self.tables.values_mut() {
            match &mut table.engine {
                ClickhouseEngine::S3Queue {
                    aws_access_key_id,
                    aws_secret_access_key,
                    ..
                }
                | ClickhouseEngine::S3 {
                    aws_access_key_id,
                    aws_secret_access_key,
                    ..
                }
                | ClickhouseEngine::IcebergS3 {
                    aws_access_key_id,
                    aws_secret_access_key,
                    ..
                } => {
                    if aws_access_key_id.is_some() {
                        *aws_access_key_id = Some(CREDENTIAL_PLACEHOLDER.to_string());
                    }
                    if aws_secret_access_key.is_some() {
                        *aws_secret_access_key = Some(CREDENTIAL_PLACEHOLDER.to_string());
                    }
                }
                _ => {}
            }

            // Mask engine-specific sensitive settings (e.g., Kafka credentials)
            if let Some(ref mut settings) = table.table_settings {
                for key in table.engine.sensitive_settings() {
                    if let Some(value) = settings.get_mut(*key) {
                        *value = CREDENTIAL_PLACEHOLDER.to_string();
                    }
                }
            }
        }

        self
    }

    /// Normalizes the infrastructure map by converting old-style SqlResource entries
    /// that are actually materialized views or regular views into structured types.
    ///
    /// This handles backward compatibility with older library versions that emitted
    /// MVs and views as generic SqlResource objects.
    ///
    /// Older library versions generated these exact patterns:
    /// - MV setup: "CREATE MATERIALIZED VIEW IF NOT EXISTS <name> TO <target> AS <select>"
    /// - View setup: "CREATE VIEW IF NOT EXISTS <name> AS <select>"
    /// - Both teardown: "DROP VIEW IF EXISTS <name>"
    /// - Both have exactly 1 setup statement and 1 teardown statement
    ///
    /// This method is idempotent - calling it multiple times produces the same result.
    ///
    /// # Returns
    /// A new infrastructure map with SqlResource entries converted to MaterializedView
    /// or View where applicable
    pub fn normalize(self) -> Self {
        // Delegate to canonicalize_tables which contains the conversion logic
        self.canonicalize_tables()
    }

    /// Canonicalizes all tables in the infrastructure map.
    ///
    /// This ensures all tables satisfy ClickHouse-specific invariants:
    /// - MergeTree tables have an ORDER BY clause (falls back to primary key)
    /// - Arrays are non-nullable (required=true)
    /// - Engines that don't support PRIMARY KEY don't have primary_key flags on columns
    ///
    /// This method should be called after loading an infrastructure map from storage
    /// to handle backward compatibility with data saved by older CLI versions.
    ///
    /// This method is idempotent - calling it multiple times produces the same result.
    pub fn canonicalize_tables(mut self) -> Self {
        self.tables = self
            .tables
            .into_iter()
            .map(|(k, t)| (k, t.canonicalize()))
            .collect();

        // Convert old SqlResource entries that are actually MVs or Views to structured types.
        // This handles backward compatibility with older library versions.
        //
        // Older library versions generated these exact patterns:
        // - MV setup: "CREATE MATERIALIZED VIEW IF NOT EXISTS <name> TO <target> AS <select>"
        // - View setup: "CREATE VIEW IF NOT EXISTS <name> AS <select>"
        // - Both teardown: "DROP VIEW IF EXISTS <name>"
        // - Both have exactly 1 setup statement and 1 teardown statement
        let mut sql_resources_to_remove = Vec::new();

        for (key, sql_resource) in &self.sql_resources {
            // Try to migrate to MaterializedView using shared helper
            if let Some(mv) =
                Self::try_migrate_sql_resource_to_mv(sql_resource, &self.default_database)
            {
                tracing::debug!(
                    "Migrating SqlResource '{}' to MaterializedView in canonicalize_tables",
                    sql_resource.name
                );
                self.materialized_views.insert(mv.name.clone(), mv);
                sql_resources_to_remove.push(key.clone());
                continue;
            }

            // Try to migrate to View using shared helper
            if let Some(view) =
                Self::try_migrate_sql_resource_to_view(sql_resource, &self.default_database)
            {
                tracing::debug!(
                    "Migrating SqlResource '{}' to View in canonicalize_tables",
                    sql_resource.name
                );
                self.views.insert(view.name.clone(), view);
                sql_resources_to_remove.push(key.clone());
            }
        }

        // Remove converted SqlResources
        for key in sql_resources_to_remove {
            self.sql_resources.remove(&key);
        }

        self
    }

    /// Loads an infrastructure map from user code
    ///
    /// # Arguments
    /// * `project` - The project to load the infrastructure map from
    /// * `resolve_credentials` - Whether to resolve credentials from environment variables.
    ///   Set to `false` for build-time operations like `typed-clickhouse check` to avoid baking credentials
    ///   into Docker images. Set to `true` for runtime operations that need to interact with infrastructure.
    ///
    /// # Returns
    /// A Result containing the infrastructure map or an error
    ///
    /// # Arguments
    /// * `project` - The project configuration
    /// * `resolve_credentials` - Whether to resolve credentials from environment
    /// * `skip_compilation` - Skip TypeScript compilation (use when watcher already compiled)
    pub async fn load_from_user_code(
        project: &Project,
        resolve_credentials: bool,
    ) -> anyhow::Result<Self> {
        // Ensure TypeScript is compiled before loading infrastructure.
        // This runs tch-build: it generates tch.generated.ts, then compiles.
        ensure_typescript_compiled(project)
            .context("Failed to compile TypeScript before loading infrastructure")?;

        let process = crate::framework::typescript::export_collectors::collect_from_index(
            project,
            &project.project_location,
        )?;

        let partial = PartialInfrastructureMap::from_subprocess(process, "index.ts").await?;

        // Warn about unloaded files in dev mode
        if !project.is_production && !partial.unloaded_files.is_empty() {
            let file_list = if partial.unloaded_files.len() <= 5 {
                partial.unloaded_files.join(", ")
            } else {
                let first_five = partial
                    .unloaded_files
                    .iter()
                    .take(5)
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(", ");
                format!(
                    "{} and {} more",
                    first_five,
                    partial.unloaded_files.len() - 5,
                )
            };

            let advice = format!(
                "Make sure they're imported or re-exported in {}/{}.",
                project.source_dir, TYPESCRIPT_MAIN_FILE
            );

            show_message_wrapper(
                MessageType::Warning,
                Message {
                    action: "Unloaded Files".to_string(),
                    details: format!(
                        "Found {} source file(s) that weren't loaded: {}. These files may contain resources that won't be registered. {}",
                        partial.unloaded_files.len(),
                        file_list,
                        advice
                    ),
                },
            );
        }

        let mut infra_map = partial.into_infra_map(
            &project.clickhouse_config.db_name,
            &project.project_location,
        )?;

        // Resolve runtime credentials at runtime if requested
        if resolve_credentials {
            infra_map
                .resolve_runtime_credentials_from_env()
                .map_err(|e| anyhow::anyhow!("Failed to resolve runtime credentials: {}", e))?;
        }

        Ok(infra_map)
    }

    /// Gets a table by its ID, returning an error if not found
    ///
    /// This method is similar to `find_table_by_id` but returns a Result
    /// instead of an Option, making it more suitable for contexts where
    /// a missing table should be treated as an error.
    ///
    /// # Arguments
    /// * `id` - The ID of the table to get
    ///
    /// # Returns
    /// A Result containing a reference to the table if found, or an InfraMapError if not found
    ///
    /// # Errors
    /// Returns `InfraMapError::TableNotFound` if no table with the given ID exists
    ///
    pub fn get_table(&self, id: &str) -> Result<&Table, InfraMapError> {
        self.find_table_by_id(id)
            .ok_or(InfraMapError::TableNotFound {
                table_id: id.to_string(),
            })
    }

    /// Finds a table by its ID
    ///
    /// # Arguments
    /// * `id` - The ID of the table to find
    ///
    /// # Returns
    /// An Option containing a reference to the table if found
    pub fn find_table_by_id(&self, id: &str) -> Option<&Table> {
        self.tables.get(id)
    }

    pub fn uses_olap(&self) -> bool {
        !self.tables.is_empty()
            || !self.dmv1_views.is_empty()
            || !self.sql_resources.is_empty()
            || !self.materialized_views.is_empty()
            || !self.views.is_empty()
    }

    pub fn fixup_default_db(&mut self, db_name: &str) {
        self.default_database = db_name.to_string();
        if self.tables.iter().any(|(id, t)| id != &t.id(db_name)) {
            // fix up IDs where the default_database might be "local",
            // or old versions which does not include DB name
            let existing_tables = mem::take(&mut self.tables);

            let mut table_id_mapping: HashMap<String, String> = HashMap::new();

            for (old_id, t) in existing_tables {
                let new_id = t.id(db_name);
                self.tables.insert(new_id.clone(), t);
                table_id_mapping.insert(old_id, new_id);
            }
        }
    }
}

/// Compare two optional TTL expressions for equivalence, accounting for ClickHouse normalization.
///
/// ClickHouse normalizes "INTERVAL N DAY" to "toIntervalDay(N)", so direct string comparison
/// will always detect false differences. This function normalizes both expressions first.
///
/// # Arguments
/// * `before` - The first TTL expression (or None)
/// * `after` - The second TTL expression (or None)
///
/// # Returns
/// `true` if the TTL expressions are semantically equivalent, `false` otherwise
fn ttl_expressions_are_equivalent(before: &Option<String>, after: &Option<String>) -> bool {
    use crate::infrastructure::olap::clickhouse::normalize_ttl_expression;
    match (before, after) {
        (None, None) => true,
        (Some(before_ttl), Some(after_ttl)) => {
            normalize_ttl_expression(before_ttl) == normalize_ttl_expression(after_ttl)
        }
        _ => false, // One has TTL, the other doesn't
    }
}

/// Check if two columns are semantically equivalent
///
/// This handles special cases like enum types where ClickHouse's representation
/// may differ from the source TypeScript but is semantically the same.
/// Also handles TTL expressions where ClickHouse normalizes INTERVAL syntax to toInterval* functions.
///
/// # Arguments
/// * `before` - The first column to compare
/// * `after` - The second column to compare
///
/// # Returns
/// `true` if the columns are semantically equivalent, `false` otherwise
fn columns_are_equivalent(
    before: &Column,
    after: &Column,
    ignore_ops: &[crate::infrastructure::olap::clickhouse::IgnorableOperation],
) -> bool {
    use crate::infrastructure::olap::clickhouse::{
        diff_strategy::{
            column_types_are_equivalent, ddl_relevant_annotations,
            normalize_column_for_low_cardinality_ignore,
        },
        IgnorableOperation,
    };

    // Check if we should ignore LowCardinality differences
    let ignore_low_cardinality =
        ignore_ops.contains(&IgnorableOperation::IgnoreStringLowCardinalityDifferences);

    // Normalize columns if ignore flag is set
    let mut normalized_before =
        normalize_column_for_low_cardinality_ignore(before, ignore_low_cardinality);
    let mut normalized_after =
        normalize_column_for_low_cardinality_ignore(after, ignore_low_cardinality);

    // If ModifyColumnTtl is ignored, treat both TTL values as equal by nulling them out
    if ignore_ops.contains(&IgnorableOperation::ModifyColumnTtl) {
        normalized_before.ttl = None;
        normalized_after.ttl = None;
    }

    // Check all non-data_type and non-ttl fields first
    if normalized_before.name != normalized_after.name
        || normalized_before.required != normalized_after.required
        || normalized_before.unique != normalized_after.unique
        // primary_key change is handled at the table level
        || normalized_before.default != normalized_after.default
        || normalized_before.materialized != normalized_after.materialized
        || normalized_before.alias != normalized_after.alias
        || ddl_relevant_annotations(&normalized_before.annotations)
            != ddl_relevant_annotations(&normalized_after.annotations)
        || normalized_before.comment != normalized_after.comment
    {
        return false;
    }

    // Special handling for TTL comparison: normalize both expressions before comparing
    if !ttl_expressions_are_equivalent(&normalized_before.ttl, &normalized_after.ttl) {
        return false;
    }

    // Special handling for codec comparison: normalize both expressions before comparing
    // This handles cases where ClickHouse adds default parameters (e.g., Delta → Delta(4))
    // The codec width depends on the column type. If the types differ, the
    // type comparison below reports the change regardless of this result.
    if !codec_expressions_are_equivalent(&before.codec, &after.codec, &after.data_type) {
        return false;
    }

    // Use ClickHouse-specific semantic comparison for data types
    // This handles special cases like enums and JSON types with order-independent typed_paths
    column_types_are_equivalent(
        &normalized_before.data_type,
        &normalized_after.data_type,
        ignore_low_cardinality,
    )
}

/// Check if two tables are equal, ignoring metadata
///
/// Metadata changes (like source file location) should not trigger redeployments.
///
/// # Arguments
/// * `a` - The first table to compare
/// * `b` - The second table to compare
///
/// # Returns
/// `true` if the tables are equal ignoring metadata, `false` otherwise
fn tables_equal_ignore_metadata(a: &Table, b: &Table) -> bool {
    let mut a = a.clone();
    let mut b = b.clone();
    a.metadata = None;
    b.metadata = None;
    a.seed_filter = Default::default();
    b.seed_filter = Default::default();
    a == b
}

/// Computes the detailed differences between two table versions
///
/// This function performs a column-by-column comparison between two tables
/// and identifies added, removed, and modified columns. For modified columns,
/// it logs the specific attributes that have changed.
///
/// # Arguments
/// * `before` - The original table
/// * `after` - The modified table
/// * `ignore_ops` - Operations to ignore during comparison (e.g., `IgnoreStringLowCardinalityDifferences`).
///   Pass an empty slice to detect all differences.
///
/// # Returns
/// A vector of `ColumnChange` objects describing the differences
pub fn compute_table_columns_diff(
    before: &Table,
    after: &Table,
    ignore_ops: &[crate::infrastructure::olap::clickhouse::IgnorableOperation],
) -> Vec<ColumnChange> {
    let mut diff = Vec::new();

    // Create a HashMap of the 'before' columns: O(n)
    let before_columns: HashMap<&String, &Column> =
        before.columns.iter().map(|col| (&col.name, col)).collect();

    // Create a HashMap of the 'after' columns: O(n)
    let after_columns: HashMap<&String, &Column> =
        after.columns.iter().map(|col| (&col.name, col)).collect();

    // Process additions and updates: O(n)
    for (i, after_col) in after.columns.iter().enumerate() {
        if let Some(&before_col) = before_columns.get(&after_col.name) {
            if !columns_are_equivalent(before_col, after_col, ignore_ops) {
                tracing::debug!(
                    "Column '{}' modified from {:?} to {:?}",
                    after_col.name,
                    before_col,
                    after_col
                );
                diff.push(ColumnChange::Updated {
                    before: before_col.clone(),
                    after: after_col.clone(),
                });
            } else {
                tracing::debug!("Column '{}' unchanged", after_col.name);
            }
        } else {
            diff.push(ColumnChange::Added {
                column: after_col.clone(),
                position_after: if i == 0 {
                    None
                } else {
                    Some(after.columns[i - 1].name.clone())
                },
            });
        }
    }

    // Process removals: O(n)
    for before_col in &before.columns {
        if !after_columns.contains_key(&before_col.name) {
            tracing::debug!("Column '{}' has been removed", before_col.name);
            diff.push(ColumnChange::Removed(before_col.clone()));
        }
    }

    diff
}

#[cfg(test)]
impl Default for InfrastructureMap {
    /// Creates a default empty infrastructure map
    ///
    /// This creates an infrastructure map with empty collections for all component types.
    /// Useful for testing or as a starting point for building a map programmatically.
    ///
    /// # Returns
    /// An empty infrastructure map
    fn default() -> Self {
        Self {
            default_database: default_database_name(),
            tables: HashMap::new(),
            dmv1_views: HashMap::new(),
            sql_resources: HashMap::new(),
            materialized_views: HashMap::new(),
            views: HashMap::new(),
            select_row_policies: HashMap::new(),
            moose_version: None,      // Not set until storage
            data_model_version: None, // Not set until storage
        }
    }
}

impl serde::Serialize for InfrastructureMap {
    /// Custom serialization with sorted keys for deterministic output.
    ///
    /// Migration files are version-controlled, so we need consistent output.
    /// Without sorted keys, HashMap serialization order is random, causing noisy diffs.
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        // We need to temporarily derive Serialize on a shadow type to avoid infinite recursion
        // Create a JSON value using the derived Serialize, then sort keys
        #[derive(serde::Serialize)]
        struct InfrastructureMapForSerialization<'a> {
            #[serde(skip_serializing_if = "Option::is_none")]
            default_database: Option<&'a String>,
            tables: &'a HashMap<String, Table>,
            dmv1_views: &'a HashMap<String, Dmv1View>,
            sql_resources: &'a HashMap<String, SqlResource>,
            materialized_views:
                &'a HashMap<String, super::infrastructure::materialized_view::MaterializedView>,
            views: &'a HashMap<String, super::infrastructure::view::View>,
            select_row_policies: &'a HashMap<String, SelectRowPolicy>,
            #[serde(skip_serializing_if = "Option::is_none")]
            moose_version: &'a Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            data_model_version: &'a Option<u32>,
        }

        // Mask credentials before serialization (for JSON migration files)
        // This is done automatically in the Serialize impl so all JSON exports are safe
        let masked_inframap = self.clone().mask_credentials_for_json_export();

        let shadow_map = InfrastructureMapForSerialization {
            default_database: Some(&masked_inframap.default_database),
            tables: &masked_inframap.tables,
            dmv1_views: &masked_inframap.dmv1_views,
            sql_resources: &masked_inframap.sql_resources,
            materialized_views: &masked_inframap.materialized_views,
            views: &masked_inframap.views,
            select_row_policies: &masked_inframap.select_row_policies,
            moose_version: &masked_inframap.moose_version,
            data_model_version: &masked_inframap.data_model_version,
        };

        // Serialize to JSON value, sort keys, then serialize that
        let json_value = serde_json::to_value(&shadow_map).map_err(serde::ser::Error::custom)?;
        let sorted_value = crate::utilities::json::sort_json_keys(json_value);
        sorted_value.serialize(serializer)
    }
}

#[cfg(test)]
mod tests {
    use crate::framework::core::infrastructure::table::IntType;
    use crate::framework::core::infrastructure_map::DefaultTableDiffStrategy;
    use crate::framework::core::infrastructure_map::{
        InfrastructureMap, OlapChange, OrderBy, TableChange,
    };
    use crate::framework::core::{
        infrastructure::table::{Column, ColumnType, Table},
        infrastructure_map::{
            compute_table_columns_diff, ColumnChange, PrimitiveSignature, PrimitiveTypes,
        },
        partial_infrastructure_map::LifeCycle,
    };
    use crate::framework::versions::Version;
    use crate::infrastructure::olap::clickhouse::config::DEFAULT_DATABASE_NAME;
    use crate::infrastructure::olap::clickhouse::queries::ClickhouseEngine;

    #[test]
    fn test_compute_table_diff() {
        let before = Table {
            name: "test_table".to_string(),
            engine: ClickhouseEngine::MergeTree,
            columns: vec![
                Column {
                    name: "id".to_string(),
                    data_type: ColumnType::Int(IntType::Int64),
                    required: true,
                    unique: true,
                    primary_key: true,
                    default: None,
                    annotations: vec![],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                },
                Column {
                    name: "name".to_string(),
                    data_type: ColumnType::String,
                    required: true,
                    unique: false,
                    primary_key: false,
                    default: None,
                    annotations: vec![],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                },
                Column {
                    name: "to_be_removed".to_string(),
                    data_type: ColumnType::String,
                    required: false,
                    unique: false,
                    primary_key: false,
                    default: None,
                    annotations: vec![],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                },
            ],
            order_by: OrderBy::Fields(vec!["id".to_string()]),
            partition_by: None,
            sample_by: None,
            version: Some(Version::from_string("1.0".to_string())),
            source_primitive: PrimitiveSignature {
                name: "test_primitive".to_string(),
                primitive_type: PrimitiveTypes::DataModel,
            },
            metadata: None,
            life_cycle: LifeCycle::FullyManaged,
            engine_params_hash: None,
            table_settings_hash: None,
            table_settings: None,
            indexes: vec![],
            projections: vec![],
            database: None,
            table_ttl_setting: None,
            cluster_name: None,
            primary_key_expression: None,
            seed_filter: Default::default(),
        };

        let after = Table {
            name: "test_table".to_string(),
            engine: ClickhouseEngine::MergeTree,
            columns: vec![
                Column {
                    name: "id".to_string(),
                    data_type: ColumnType::BigInt, // Changed type
                    required: true,
                    unique: true,
                    primary_key: true,
                    default: None,
                    annotations: vec![],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                },
                Column {
                    name: "name".to_string(),
                    data_type: ColumnType::String,
                    required: true,
                    unique: false,
                    primary_key: false,
                    default: None,
                    annotations: vec![],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                },
                Column {
                    name: "age".to_string(), // New column
                    data_type: ColumnType::Int(IntType::Int64),
                    required: false,
                    unique: false,
                    primary_key: false,
                    default: None,
                    annotations: vec![],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                },
            ],
            order_by: OrderBy::Fields(vec!["id".to_string(), "name".to_string()]), // Changed order_by
            partition_by: None,
            sample_by: None,
            version: Some(Version::from_string("1.1".to_string())),
            source_primitive: PrimitiveSignature {
                name: "test_primitive".to_string(),
                primitive_type: PrimitiveTypes::DataModel,
            },
            metadata: None,
            life_cycle: LifeCycle::FullyManaged,
            engine_params_hash: None,
            table_settings_hash: None,
            table_settings: None,
            indexes: vec![],
            projections: vec![],
            database: None,
            table_ttl_setting: None,
            cluster_name: None,
            primary_key_expression: None,
            seed_filter: Default::default(),
        };

        let diff = compute_table_columns_diff(&before, &after, &[]);

        assert_eq!(diff.len(), 3);
        assert!(
            matches!(&diff[0], ColumnChange::Updated { before, after } if before.name == "id" && matches!(after.data_type, ColumnType::BigInt))
        );
        assert!(
            matches!(&diff[1], ColumnChange::Added{column, position_after: Some(pos) } if column.name == "age" && pos == "name")
        );
        assert!(matches!(&diff[2], ColumnChange::Removed(col) if col.name == "to_be_removed"));
    }

    #[test]
    fn test_lifecycle_aware_table_diff() {
        // Test DeletionProtected table filtering out column removals
        let mut before_table = super::diff_tests::create_test_table("test_table", "1.0");
        before_table.life_cycle = LifeCycle::DeletionProtected;
        before_table.columns = vec![
            Column {
                name: "id".to_string(),
                data_type: ColumnType::Int(IntType::Int64),
                required: true,
                unique: false,
                primary_key: true,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
            Column {
                name: "to_remove".to_string(),
                data_type: ColumnType::String,
                required: false,
                unique: false,
                primary_key: false,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
        ];

        let mut after_table = super::diff_tests::create_test_table("test_table", "1.0");
        after_table.life_cycle = LifeCycle::DeletionProtected;
        after_table.columns = vec![
            Column {
                name: "id".to_string(),
                data_type: ColumnType::Int(IntType::Int64),
                required: true,
                unique: false,
                primary_key: true,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
            Column {
                name: "new_column".to_string(),
                data_type: ColumnType::String,
                required: false,
                unique: false,
                primary_key: false,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
        ];

        // Test normal diff (should show removal and addition)
        let normal_diff = InfrastructureMap::simple_table_diff(&before_table, &after_table);
        assert!(normal_diff.is_some());
        if let Some(TableChange::Updated { column_changes, .. }) = normal_diff {
            assert_eq!(column_changes.len(), 2); // One removal, one addition
            assert!(column_changes
                .iter()
                .any(|c| matches!(c, ColumnChange::Removed(_))));
            assert!(column_changes
                .iter()
                .any(|c| matches!(c, ColumnChange::Added { .. })));
        }

        // Test lifecycle-aware diff (should filter out removal, keep addition)
        let lifecycle_diff =
            InfrastructureMap::simple_table_diff_with_lifecycle(&before_table, &after_table);
        assert!(lifecycle_diff.is_some());
        if let Some(TableChange::Updated { column_changes, .. }) = lifecycle_diff {
            assert_eq!(column_changes.len(), 1); // Only addition, removal filtered out
            assert!(column_changes
                .iter()
                .all(|c| matches!(c, ColumnChange::Added { .. })));
            assert!(!column_changes
                .iter()
                .any(|c| matches!(c, ColumnChange::Removed(_))));
        }
    }

    #[test]
    fn test_externally_managed_diff_filtering() {
        let mut map1 = InfrastructureMap::default();
        let map2 = InfrastructureMap::default();

        // Create externally managed table that would normally be removed
        let mut externally_managed_table =
            super::diff_tests::create_test_table("external_table", "1.0");
        externally_managed_table.life_cycle = LifeCycle::ExternallyManaged;
        map1.tables.insert(
            externally_managed_table.id(DEFAULT_DATABASE_NAME),
            externally_managed_table.clone(),
        );

        let changes =
            map1.diff_with_table_strategy(&map2, &DefaultTableDiffStrategy, true, false, &[]);

        // Should have no OLAP changes (table removal filtered out)
        let table_removals = changes
            .olap_changes
            .iter()
            .filter(|c| matches!(c, OlapChange::Table(TableChange::Removed(_))))
            .count();
        assert_eq!(
            table_removals, 0,
            "Externally managed table should not be removed"
        );
    }

    /// Mock strategy that converts all updates to drop+create operations
    /// This simulates ClickHouse behavior for ORDER BY changes
    struct DropCreateStrategy;

    impl super::TableDiffStrategy for DropCreateStrategy {
        fn diff_table_update(
            &self,
            before: &Table,
            after: &Table,
            _column_changes: Vec<super::ColumnChange>,
            _order_by_change: super::OrderByChange,
            _partition_by_change: super::PartitionByChange,
            _default_database: &str,
        ) -> Vec<OlapChange> {
            // Simulate strategy converting update to drop+create
            vec![
                OlapChange::Table(TableChange::Removed(before.clone())),
                OlapChange::Table(TableChange::Added(after.clone())),
            ]
        }
    }

    #[test]
    fn test_deletion_protected_table_blocks_strategy_drop() {
        // Test that deletion protection works even when strategy converts update to drop+create
        let mut map1 = InfrastructureMap::default();
        let mut map2 = InfrastructureMap::default();

        // Create a DeletionProtected table that will be "updated"
        let mut before_table = super::diff_tests::create_test_table("protected_table", "1.0");
        before_table.life_cycle = LifeCycle::DeletionProtected;
        before_table.order_by = OrderBy::Fields(vec!["id".to_string()]);
        before_table.columns = vec![Column {
            name: "id".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: true,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        }];

        let mut after_table = before_table.clone();
        after_table.order_by = OrderBy::Fields(vec!["id".to_string(), "name".to_string()]);
        after_table.columns.push(Column {
            name: "name".to_string(),
            data_type: ColumnType::String,
            required: false,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        map1.tables
            .insert(before_table.id(DEFAULT_DATABASE_NAME), before_table.clone());
        map2.tables
            .insert(after_table.id(DEFAULT_DATABASE_NAME), after_table.clone());

        // Use the DropCreateStrategy which will try to emit drop+create
        let changes = map1.diff_with_table_strategy(
            &map2,
            &DropCreateStrategy,
            true, // respect_life_cycle = true
            false,
            &[],
        );

        // Verify the drop operation was filtered out
        let table_removals = changes
            .olap_changes
            .iter()
            .filter(|c| matches!(c, OlapChange::Table(TableChange::Removed(_))))
            .count();
        assert_eq!(
            table_removals, 0,
            "DeletionProtected table should block strategy-generated drop operation"
        );

        // The orphan addition should also be blocked to avoid "table already exists" errors
        let table_additions = changes
            .olap_changes
            .iter()
            .filter(|c| matches!(c, OlapChange::Table(TableChange::Added(_))))
            .count();
        assert_eq!(
            table_additions, 0,
            "Orphan CREATE should be blocked when DROP is blocked for DeletionProtected tables"
        );
    }

    #[test]
    fn test_externally_managed_table_blocks_strategy_drop() {
        // Test that ExternallyManaged tables also block strategy-generated drops
        let mut map1 = InfrastructureMap::default();
        let mut map2 = InfrastructureMap::default();

        let mut before_table = super::diff_tests::create_test_table("external_table", "1.0");
        before_table.life_cycle = LifeCycle::ExternallyManaged;
        before_table.order_by = OrderBy::Fields(vec!["id".to_string()]);
        before_table.columns = vec![Column {
            name: "id".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: true,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        }];

        let mut after_table = before_table.clone();
        after_table.order_by = OrderBy::Fields(vec!["id".to_string(), "name".to_string()]);

        map1.tables
            .insert(before_table.id(DEFAULT_DATABASE_NAME), before_table.clone());
        map2.tables
            .insert(after_table.id(DEFAULT_DATABASE_NAME), after_table.clone());

        let changes = map1.diff_with_table_strategy(
            &map2,
            &DropCreateStrategy,
            true, // respect_life_cycle = true
            false,
            &[],
        );

        // Verify the drop operation was filtered out
        let table_removals = changes
            .olap_changes
            .iter()
            .filter(|c| matches!(c, OlapChange::Table(TableChange::Removed(_))))
            .count();
        assert_eq!(
            table_removals, 0,
            "ExternallyManaged table should block strategy-generated drop operation"
        );
    }

    #[test]
    fn test_fully_managed_table_allows_strategy_drop() {
        // Test that FullyManaged tables allow strategy-generated drops
        let mut map1 = InfrastructureMap::default();
        let mut map2 = InfrastructureMap::default();

        let mut before_table = super::diff_tests::create_test_table("managed_table", "1.0");
        before_table.life_cycle = LifeCycle::FullyManaged;
        before_table.order_by = OrderBy::Fields(vec!["id".to_string()]);
        before_table.columns = vec![Column {
            name: "id".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: true,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        }];

        let mut after_table = before_table.clone();
        after_table.order_by = OrderBy::Fields(vec!["id".to_string(), "name".to_string()]);

        map1.tables
            .insert(before_table.id(DEFAULT_DATABASE_NAME), before_table.clone());
        map2.tables
            .insert(after_table.id(DEFAULT_DATABASE_NAME), after_table.clone());

        let changes = map1.diff_with_table_strategy(
            &map2,
            &DropCreateStrategy,
            true, // respect_life_cycle = true
            false,
            &[],
        );

        // Verify both drop and create operations are present
        let table_removals = changes
            .olap_changes
            .iter()
            .filter(|c| matches!(c, OlapChange::Table(TableChange::Removed(_))))
            .count();
        assert_eq!(
            table_removals, 1,
            "FullyManaged table should allow strategy-generated drop operation"
        );

        let table_additions = changes
            .olap_changes
            .iter()
            .filter(|c| matches!(c, OlapChange::Table(TableChange::Added(_))))
            .count();
        assert_eq!(table_additions, 1, "Table addition should be present");
    }

    #[test]
    fn test_lifecycle_transition_to_protected() {
        // Test that lifecycle protection works when transitioning FROM FullyManaged TO DeletionProtected
        // This is a critical edge case: the table starts as FullyManaged but should be protected
        // because the TARGET state is DeletionProtected
        let mut map1 = InfrastructureMap::default();
        let mut map2 = InfrastructureMap::default();

        let mut before_table = super::diff_tests::create_test_table("table", "1.0");
        before_table.life_cycle = LifeCycle::FullyManaged; // START as FullyManaged
        before_table.order_by = OrderBy::Fields(vec!["id".to_string()]);
        before_table.columns = vec![Column {
            name: "id".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: true,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        }];

        let mut after_table = before_table.clone();
        after_table.life_cycle = LifeCycle::DeletionProtected; // TRANSITION to DeletionProtected
        after_table.order_by = OrderBy::Fields(vec!["id".to_string(), "name".to_string()]);

        map1.tables
            .insert(before_table.id(DEFAULT_DATABASE_NAME), before_table.clone());
        map2.tables
            .insert(after_table.id(DEFAULT_DATABASE_NAME), after_table.clone());

        let changes = map1.diff_with_table_strategy(
            &map2,
            &DropCreateStrategy,
            true, // respect_life_cycle = true
            false,
            &[],
        );

        // The drop should be blocked because TARGET lifecycle is DeletionProtected
        let table_removals = changes
            .olap_changes
            .iter()
            .filter(|c| matches!(c, OlapChange::Table(TableChange::Removed(_))))
            .count();
        assert_eq!(
            table_removals, 0,
            "DROP should be blocked when transitioning TO DeletionProtected lifecycle"
        );

        // The orphan CREATE should also be blocked
        let table_additions = changes
            .olap_changes
            .iter()
            .filter(|c| matches!(c, OlapChange::Table(TableChange::Added(_))))
            .count();
        assert_eq!(
            table_additions, 0,
            "Orphan CREATE should be blocked when DROP is blocked during lifecycle transition"
        );
    }

    #[test]
    fn test_lifecycle_protection_can_be_disabled() {
        // Test that lifecycle protection can be disabled with respect_life_cycle=false
        let mut map1 = InfrastructureMap::default();
        let mut map2 = InfrastructureMap::default();

        let mut before_table = super::diff_tests::create_test_table("protected_table", "1.0");
        before_table.life_cycle = LifeCycle::DeletionProtected;
        before_table.order_by = OrderBy::Fields(vec!["id".to_string()]);
        before_table.columns = vec![Column {
            name: "id".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: true,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        }];

        let mut after_table = before_table.clone();
        after_table.order_by = OrderBy::Fields(vec!["id".to_string(), "name".to_string()]);

        map1.tables
            .insert(before_table.id(DEFAULT_DATABASE_NAME), before_table.clone());
        map2.tables
            .insert(after_table.id(DEFAULT_DATABASE_NAME), after_table.clone());

        let changes = map1.diff_with_table_strategy(
            &map2,
            &DropCreateStrategy,
            false, // respect_life_cycle = false
            false,
            &[],
        );

        // When lifecycle protection is disabled, drops should go through
        let table_removals = changes
            .olap_changes
            .iter()
            .filter(|c| matches!(c, OlapChange::Table(TableChange::Removed(_))))
            .count();
        assert_eq!(
            table_removals, 1,
            "When respect_life_cycle=false, drops should not be blocked"
        );
    }
}

#[cfg(test)]
mod diff_tests {
    use super::*;
    use crate::framework::core::infrastructure::table::{Column, ColumnType, FloatType, IntType};
    use crate::framework::versions::Version;
    use crate::infrastructure::olap::clickhouse::queries::ClickhouseEngine;
    use serde_json::Value as JsonValue;

    // Helper function to create a basic test table
    pub fn create_test_table(name: &str, version: &str) -> Table {
        Table {
            name: name.to_string(),
            engine: ClickhouseEngine::MergeTree,
            columns: vec![],
            order_by: OrderBy::Fields(vec![]),
            partition_by: None,
            sample_by: None,
            version: Some(Version::from_string(version.to_string())),
            source_primitive: PrimitiveSignature {
                name: "test_primitive".to_string(),
                primitive_type: PrimitiveTypes::DataModel,
            },
            metadata: None,
            life_cycle: LifeCycle::FullyManaged,
            engine_params_hash: None,
            table_settings_hash: None,
            table_settings: None,
            indexes: vec![],
            projections: vec![],
            database: None,
            table_ttl_setting: None,
            cluster_name: None,
            primary_key_expression: None,
            seed_filter: Default::default(),
        }
    }

    #[test]
    fn test_empty_tables_no_changes() {
        let table1 = create_test_table("test", "1.0");
        let table2 = create_test_table("test", "1.0");

        let diff = compute_table_columns_diff(&table1, &table2, &[]);
        assert!(diff.is_empty(), "Expected no changes between empty tables");
    }

    #[test]
    fn test_column_addition() {
        let before = create_test_table("test", "1.0");
        let mut after = create_test_table("test", "1.0");

        after.columns.push(Column {
            name: "new_column".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        let diff = compute_table_columns_diff(&before, &after, &[]);
        assert_eq!(diff.len(), 1, "Expected one change");
        match &diff[0] {
            ColumnChange::Added {
                column: col,
                position_after: None,
            } => {
                assert_eq!(col.name, "new_column");
                assert_eq!(col.data_type, ColumnType::Int(IntType::Int64));
            }
            _ => panic!("Expected Added change"),
        }
    }

    #[test]
    fn test_column_removal() {
        let mut before = create_test_table("test", "1.0");
        let after = create_test_table("test", "1.0");

        before.columns.push(Column {
            name: "to_remove".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        let diff = compute_table_columns_diff(&before, &after, &[]);
        assert_eq!(diff.len(), 1, "Expected one change");
        match &diff[0] {
            ColumnChange::Removed(col) => {
                assert_eq!(col.name, "to_remove");
                assert_eq!(col.data_type, ColumnType::Int(IntType::Int64));
            }
            _ => panic!("Expected Removed change"),
        }
    }

    #[test]
    fn test_column_type_change() {
        let mut before = create_test_table("test", "1.0");
        let mut after = create_test_table("test", "1.0");

        before.columns.push(Column {
            name: "age".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        after.columns.push(Column {
            name: "age".to_string(),
            data_type: ColumnType::BigInt,
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        let diff = compute_table_columns_diff(&before, &after, &[]);
        assert_eq!(diff.len(), 1, "Expected one change");
        match &diff[0] {
            ColumnChange::Updated {
                before: b,
                after: a,
            } => {
                assert_eq!(b.name, "age");
                assert_eq!(b.data_type, ColumnType::Int(IntType::Int64));
                assert_eq!(a.data_type, ColumnType::BigInt);
            }
            _ => panic!("Expected Updated change"),
        }
    }

    #[test]
    fn test_multiple_changes() {
        let mut before = create_test_table("test", "1.0");
        let mut after = create_test_table("test", "1.0");

        // Add columns to before table
        before.columns.extend(vec![
            Column {
                name: "id".to_string(),
                data_type: ColumnType::Int(IntType::Int64),
                required: true,
                unique: true,
                primary_key: true,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
            Column {
                name: "to_remove".to_string(),
                data_type: ColumnType::String,
                required: false,
                unique: false,
                primary_key: false,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
            Column {
                name: "to_modify".to_string(),
                data_type: ColumnType::Int(IntType::Int64),
                required: false,
                unique: false,
                primary_key: false,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
        ]);

        // Add columns to after table
        after.columns.extend(vec![
            Column {
                name: "id".to_string(), // unchanged
                data_type: ColumnType::Int(IntType::Int64),
                required: true,
                unique: true,
                primary_key: true,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
            Column {
                name: "to_modify".to_string(), // modified
                data_type: ColumnType::Int(IntType::Int64),
                required: true, // changed
                unique: true,   // changed
                primary_key: false,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
            Column {
                name: "new_column".to_string(), // added
                data_type: ColumnType::String,
                required: false,
                unique: false,
                primary_key: false,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
        ]);

        let diff = compute_table_columns_diff(&before, &after, &[]);
        assert_eq!(diff.len(), 3, "Expected three changes");

        // Count each type of change
        let mut added = 0;
        let mut removed = 0;
        let mut updated = 0;

        for change in diff {
            match change {
                ColumnChange::Added {
                    column: col,
                    position_after,
                } => {
                    assert_eq!(col.name, "new_column");
                    assert_eq!(position_after.as_deref(), Some("to_modify"));
                    added += 1;
                }
                ColumnChange::Removed(col) => {
                    assert_eq!(col.name, "to_remove");
                    removed += 1;
                }
                ColumnChange::Updated {
                    before: b,
                    after: a,
                } => {
                    assert_eq!(b.name, "to_modify");
                    assert_eq!(a.name, "to_modify");
                    assert!(!b.required && a.required);
                    assert!(!b.unique && a.unique);
                    updated += 1;
                }
            }
        }

        assert_eq!(added, 1, "Expected one addition");
        assert_eq!(removed, 1, "Expected one removal");
        assert_eq!(updated, 1, "Expected one update");
    }

    #[test]
    fn test_order_by_changes() {
        let mut before = create_test_table("test", "1.0");
        let mut after = create_test_table("test", "1.0");

        before.order_by = OrderBy::Fields(vec!["id".to_string()]);
        after.order_by = OrderBy::Fields(vec!["id".to_string(), "name".to_string()]);

        // Set database field for both tables
        before.database = Some(DEFAULT_DATABASE_NAME.to_string());
        after.database = Some(DEFAULT_DATABASE_NAME.to_string());

        let before_id = before.id(DEFAULT_DATABASE_NAME);
        let after_id = after.id(DEFAULT_DATABASE_NAME);

        let mut changes = Vec::new();
        InfrastructureMap::diff_tables(
            &HashMap::from([(before_id.clone(), before)]),
            &HashMap::from([(after_id, after)]),
            &mut changes,
            true,
            DEFAULT_DATABASE_NAME,
        );

        assert_eq!(changes.len(), 1, "Expected one change");
        match &changes[0] {
            OlapChange::Table(TableChange::Updated {
                order_by_change, ..
            }) => {
                assert_eq!(
                    order_by_change.before,
                    OrderBy::Fields(vec!["id".to_string(),])
                );
                assert_eq!(
                    order_by_change.after,
                    OrderBy::Fields(vec!["id".to_string(), "name".to_string(),])
                );
            }
            _ => panic!("Expected Updated change with order_by modification"),
        }
    }

    #[test]
    fn test_engine_change_detects_update() {
        let mut before = create_test_table("test", "1.0");
        let mut after = create_test_table("test", "1.0");

        before.engine = ClickhouseEngine::MergeTree;
        after.engine = ClickhouseEngine::ReplacingMergeTree {
            ver: None,
            is_deleted: None,
        };

        // Set database field for both tables
        before.database = Some(DEFAULT_DATABASE_NAME.to_string());
        after.database = Some(DEFAULT_DATABASE_NAME.to_string());

        let before_id = before.id(DEFAULT_DATABASE_NAME);
        let after_id = after.id(DEFAULT_DATABASE_NAME);

        let mut changes = Vec::new();
        InfrastructureMap::diff_tables(
            &HashMap::from([(before_id.clone(), before)]),
            &HashMap::from([(after_id, after)]),
            &mut changes,
            true,
            DEFAULT_DATABASE_NAME,
        );

        assert_eq!(changes.len(), 1, "Expected one change");
        match &changes[0] {
            OlapChange::Table(TableChange::Updated {
                before: b,
                after: a,
                ..
            }) => {
                assert!(matches!(&b.engine, ClickhouseEngine::MergeTree));
                assert!(matches!(
                    &a.engine,
                    ClickhouseEngine::ReplacingMergeTree { .. }
                ));
            }
            _ => panic!("Expected Updated change with engine modification"),
        }
    }

    #[test]
    fn test_column_default_value_change() {
        let mut before = create_test_table("test", "1.0");
        let mut after = create_test_table("test", "1.0");

        before.columns.push(Column {
            name: "count".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: false,
            default: Some("auto_increment".to_string()),
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        after.columns.push(Column {
            name: "count".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: false,
            default: Some("now()".to_string()),
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        let diff = compute_table_columns_diff(&before, &after, &[]);
        assert_eq!(diff.len(), 1, "Expected one change");
        match &diff[0] {
            ColumnChange::Updated {
                before: b,
                after: a,
            } => {
                assert_eq!(b.default.as_deref(), Some("auto_increment"));
                assert_eq!(a.default.as_deref(), Some("now()"));
            }
            _ => panic!("Expected Updated change"),
        }
    }

    #[test]
    fn test_column_default_removal() {
        // Test that removing a DEFAULT value (Some -> None) is detected as a change
        let mut before = create_test_table("test", "1.0");
        let mut after = create_test_table("test", "1.0");

        // Column with a DEFAULT value
        before.columns.push(Column {
            name: "status".to_string(),
            data_type: ColumnType::String,
            required: true,
            unique: false,
            primary_key: false,
            default: Some("'pending'".to_string()), // Has DEFAULT
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        // Same column without DEFAULT value
        after.columns.push(Column {
            name: "status".to_string(),
            data_type: ColumnType::String,
            required: true,
            unique: false,
            primary_key: false,
            default: None, // No DEFAULT
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        let diff = compute_table_columns_diff(&before, &after, &[]);
        assert_eq!(diff.len(), 1, "Expected one change for DEFAULT removal");
        match &diff[0] {
            ColumnChange::Updated {
                before: b,
                after: a,
            } => {
                assert_eq!(
                    b.default.as_deref(),
                    Some("'pending'"),
                    "Before should have DEFAULT"
                );
                assert_eq!(a.default, None, "After should have no DEFAULT");
            }
            _ => panic!("Expected Updated change for DEFAULT removal"),
        }
    }

    #[test]
    fn test_no_changes_with_reordered_columns() {
        let mut before = create_test_table("test", "1.0");
        let mut after = create_test_table("test", "1.0");

        // Add columns in one order
        before.columns.extend(vec![
            Column {
                name: "id".to_string(),
                data_type: ColumnType::Int(IntType::Int64),
                required: true,
                unique: true,
                primary_key: true,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
            Column {
                name: "name".to_string(),
                data_type: ColumnType::String,
                required: true,
                unique: false,
                primary_key: false,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
        ]);

        // Add same columns in different order
        after.columns.extend(vec![
            Column {
                name: "name".to_string(),
                data_type: ColumnType::String,
                required: true,
                unique: false,
                primary_key: false,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
            Column {
                name: "id".to_string(),
                data_type: ColumnType::Int(IntType::Int64),
                required: true,
                unique: true,
                primary_key: true,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            },
        ]);

        let diff = compute_table_columns_diff(&before, &after, &[]);
        assert!(
            diff.is_empty(),
            "Expected no changes despite reordered columns"
        );
    }

    #[test]
    fn test_large_table_performance() {
        let mut before = create_test_table("test", "1.0");
        let mut after = create_test_table("test", "1.0");

        // Add 1000 columns to both tables
        for i in 0..1000 {
            let col = Column {
                name: format!("col_{i}"),
                data_type: ColumnType::Int(IntType::Int64),
                required: true,
                unique: false,
                primary_key: false,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            };
            before.columns.push(col.clone());
            after.columns.push(col);
        }

        // Add one change in the middle
        if let Some(col) = after.columns.get_mut(500) {
            col.data_type = ColumnType::BigInt;
        }

        let diff = compute_table_columns_diff(&before, &after, &[]);
        assert_eq!(diff.len(), 1, "Expected one change in large table");
    }

    #[test]
    fn test_all_column_types() {
        let mut before = create_test_table("test", "1.0");
        let mut after = create_test_table("test", "1.0");

        let column_types = [
            ColumnType::Int(IntType::Int64),
            ColumnType::BigInt,
            ColumnType::Float(FloatType::Float64),
            ColumnType::String,
            ColumnType::Boolean,
            ColumnType::DateTime { precision: None },
            ColumnType::Json(Default::default()),
            ColumnType::Uuid,
        ];

        for (i, col_type) in column_types.iter().enumerate() {
            before.columns.push(Column {
                name: format!("col_{i}"),
                data_type: col_type.clone(),
                required: true,
                unique: false,
                primary_key: false,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            });

            // Change every other column type in the after table
            let after_type = if i % 2 == 0 {
                col_type.clone()
            } else {
                // For odd-numbered columns, always change the type
                match col_type {
                    ColumnType::Int(IntType::Int64) => ColumnType::BigInt,
                    ColumnType::BigInt => ColumnType::Int(IntType::Int64),
                    ColumnType::Float(FloatType::Float64) => ColumnType::Decimal {
                        precision: 10,
                        scale: 0,
                    },
                    ColumnType::String => ColumnType::Json(Default::default()),
                    ColumnType::Boolean => ColumnType::Int(IntType::Int64),
                    ColumnType::DateTime { precision: None } => ColumnType::String,
                    ColumnType::Json(_) => ColumnType::String,
                    ColumnType::Uuid => ColumnType::String,
                    _ => ColumnType::String, // Fallback for any other types
                }
            };

            after.columns.push(Column {
                name: format!("col_{i}"),
                data_type: after_type,
                required: true,
                unique: false,
                primary_key: false,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            });
        }

        let diff = compute_table_columns_diff(&before, &after, &[]);

        assert_eq!(
            diff.len(),
            column_types.len() / 2,
            "Expected changes for half of the columns"
        );
    }

    #[test]
    fn test_complex_annotation_changes() {
        let mut before = create_test_table("test", "1.0");
        let mut after = create_test_table("test", "1.0");

        before.columns.push(Column {
            name: "annotated_col".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![
                ("index".to_string(), JsonValue::Bool(true)),
                ("deprecated".to_string(), JsonValue::Bool(true)),
            ],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        after.columns.push(Column {
            name: "annotated_col".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![
                ("index".to_string(), JsonValue::Bool(true)),
                ("new_annotation".to_string(), JsonValue::Bool(true)),
            ],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        // None of these annotations reach the DDL, so swapping them changes
        // nothing ClickHouse could store.
        let diff = compute_table_columns_diff(&before, &after, &[]);
        assert!(
            diff.is_empty(),
            "Annotations that do not affect DDL must not produce a change: {diff:?}"
        );

        // Adding one that does is a real change.
        after
            .columns
            .last_mut()
            .unwrap()
            .annotations
            .push(("LowCardinality".to_string(), JsonValue::Bool(true)));
        let diff = compute_table_columns_diff(&before, &after, &[]);
        assert_eq!(
            diff.len(),
            1,
            "Expected one change for a DDL-relevant annotation"
        );
        match &diff[0] {
            ColumnChange::Updated { after: a, .. } => {
                assert!(a.annotations.iter().any(|(k, _)| k == "LowCardinality"));
            }
            _ => panic!("Expected Updated change"),
        }
    }

    #[test]
    fn test_edge_cases() {
        let mut before = create_test_table("test", "1.0");
        let mut after = create_test_table("test", "1.0");

        // Test empty string column name
        before.columns.push(Column {
            name: "".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        after.columns.push(Column {
            name: "".to_string(),
            data_type: ColumnType::BigInt,
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        // Test special characters in column name
        before.columns.push(Column {
            name: "special!@#$%^&*()".to_string(),
            data_type: ColumnType::String,
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        after.columns.push(Column {
            name: "special!@#$%^&*()".to_string(),
            data_type: ColumnType::String,
            required: false,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        let diff = compute_table_columns_diff(&before, &after, &[]);
        assert_eq!(diff.len(), 2, "Expected changes for edge case columns");
    }

    #[test]
    fn test_columns_are_equivalent_with_enums() {
        use crate::framework::core::infrastructure::table::IntType;
        use crate::framework::core::infrastructure::table::{
            Column, ColumnType, DataEnum, EnumMember, EnumValue,
        };

        // Test 1: Identical columns should be equivalent
        let col1 = Column {
            name: "status".to_string(),
            data_type: ColumnType::String,
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };
        let col2 = col1.clone();
        assert!(columns_are_equivalent(&col1, &col2, &[]));

        // Test 2: Different names should not be equivalent
        let mut col3 = col1.clone();
        col3.name = "different".to_string();
        assert!(!columns_are_equivalent(&col1, &col3, &[]));

        // Test 2b: Different comments should not be equivalent
        let mut col_with_comment = col1.clone();
        col_with_comment.comment = Some("User documentation".to_string());
        assert!(!columns_are_equivalent(&col1, &col_with_comment, &[]));

        // Test 3: String enum from TypeScript vs integer enum from ClickHouse
        let typescript_enum_col = Column {
            name: "record_type".to_string(),
            data_type: ColumnType::Enum(DataEnum {
                name: "RecordType".to_string(),
                values: vec![
                    EnumMember {
                        name: "TEXT".to_string(),
                        value: EnumValue::String("text".to_string()),
                    },
                    EnumMember {
                        name: "EMAIL".to_string(),
                        value: EnumValue::String("email".to_string()),
                    },
                ],
            }),
            required: true,
            unique: false,
            primary_key: true,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        let clickhouse_enum_col = Column {
            name: "record_type".to_string(),
            data_type: ColumnType::Enum(DataEnum {
                name: "Enum8".to_string(),
                values: vec![
                    EnumMember {
                        name: "text".to_string(),
                        value: EnumValue::Int(1),
                    },
                    EnumMember {
                        name: "email".to_string(),
                        value: EnumValue::Int(2),
                    },
                ],
            }),
            required: true,
            unique: false,
            primary_key: true,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        // These should be equivalent due to the enum semantic comparison
        assert!(columns_are_equivalent(
            &clickhouse_enum_col,
            &typescript_enum_col,
            &[]
        ));

        // Test 4: Different enum values should not be equivalent
        let different_enum_col = Column {
            name: "record_type".to_string(),
            data_type: ColumnType::Enum(DataEnum {
                name: "RecordType".to_string(),
                values: vec![EnumMember {
                    name: "TEXT".to_string(),
                    value: EnumValue::String("different".to_string()),
                }],
            }),
            required: true,
            unique: false,
            primary_key: true,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        assert!(!columns_are_equivalent(
            &typescript_enum_col,
            &different_enum_col,
            &[]
        ));

        // Test 5: Non-enum types should use standard equality
        let int_col1 = Column {
            name: "count".to_string(),
            data_type: ColumnType::Int(IntType::Int64),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        let int_col2 = Column {
            name: "count".to_string(),
            data_type: ColumnType::Int(IntType::Int32),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        assert!(!columns_are_equivalent(&int_col1, &int_col2, &[]));
    }

    #[test]
    fn test_columns_are_equivalent_with_json_typed_paths() {
        use crate::framework::core::infrastructure::table::IntType;
        use crate::framework::core::infrastructure::table::{Column, ColumnType, JsonOptions};

        // Test: JSON columns with typed_paths in different order should be equivalent
        let json_col1 = Column {
            name: "data".to_string(),
            data_type: ColumnType::Json(JsonOptions {
                max_dynamic_paths: Some(10),
                max_dynamic_types: Some(5),
                typed_paths: vec![
                    ("path1".to_string(), ColumnType::Int(IntType::Int64)),
                    ("path2".to_string(), ColumnType::String),
                    ("path3".to_string(), ColumnType::Boolean),
                ],
                skip_paths: vec!["skip1".to_string()],
                skip_regexps: vec!["^temp".to_string()],
            }),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        let json_col2 = Column {
            name: "data".to_string(),
            data_type: ColumnType::Json(JsonOptions {
                max_dynamic_paths: Some(10),
                max_dynamic_types: Some(5),
                typed_paths: vec![
                    ("path3".to_string(), ColumnType::Boolean),
                    ("path1".to_string(), ColumnType::Int(IntType::Int64)),
                    ("path2".to_string(), ColumnType::String),
                ],
                skip_paths: vec!["skip1".to_string()],
                skip_regexps: vec!["^temp".to_string()],
            }),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        // These should be equivalent - order of typed_paths doesn't matter
        assert!(columns_are_equivalent(&json_col1, &json_col2, &[]));

        // Test: Different typed_paths should not be equivalent
        let json_col3 = Column {
            name: "data".to_string(),
            data_type: ColumnType::Json(JsonOptions {
                max_dynamic_paths: Some(10),
                max_dynamic_types: Some(5),
                typed_paths: vec![
                    ("path1".to_string(), ColumnType::Int(IntType::Int64)),
                    ("path2".to_string(), ColumnType::Int(IntType::Int32)), // Different type
                ],
                skip_paths: vec!["skip1".to_string()],
                skip_regexps: vec!["^temp".to_string()],
            }),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        assert!(!columns_are_equivalent(&json_col1, &json_col3, &[]));

        // Test: Different max_dynamic_paths should not be equivalent
        let json_col4 = Column {
            name: "data".to_string(),
            data_type: ColumnType::Json(JsonOptions {
                max_dynamic_paths: Some(20), // Different value
                max_dynamic_types: Some(5),
                typed_paths: vec![
                    ("path1".to_string(), ColumnType::Int(IntType::Int64)),
                    ("path2".to_string(), ColumnType::String),
                    ("path3".to_string(), ColumnType::Boolean),
                ],
                skip_paths: vec!["skip1".to_string()],
                skip_regexps: vec!["^temp".to_string()],
            }),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        assert!(!columns_are_equivalent(&json_col1, &json_col4, &[]));
    }

    #[test]
    fn test_columns_are_equivalent_with_nested_json() {
        use crate::framework::core::infrastructure::table::IntType;
        use crate::framework::core::infrastructure::table::{Column, ColumnType, JsonOptions};

        // Test: Nested JSON columns with typed_paths in different order should be equivalent
        let nested_json_col1 = Column {
            name: "data".to_string(),
            data_type: ColumnType::Json(JsonOptions {
                max_dynamic_paths: None,
                max_dynamic_types: None,
                typed_paths: vec![
                    (
                        "nested".to_string(),
                        ColumnType::Json(JsonOptions {
                            max_dynamic_paths: None,
                            max_dynamic_types: None,
                            typed_paths: vec![
                                ("a".to_string(), ColumnType::Int(IntType::Int64)),
                                ("b".to_string(), ColumnType::String),
                            ],
                            skip_paths: vec![],
                            skip_regexps: vec![],
                        }),
                    ),
                    ("simple".to_string(), ColumnType::Boolean),
                ],
                skip_paths: vec![],
                skip_regexps: vec![],
            }),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        let nested_json_col2 = Column {
            name: "data".to_string(),
            data_type: ColumnType::Json(JsonOptions {
                max_dynamic_paths: None,
                max_dynamic_types: None,
                typed_paths: vec![
                    ("simple".to_string(), ColumnType::Boolean),
                    (
                        "nested".to_string(),
                        ColumnType::Json(JsonOptions {
                            max_dynamic_paths: None,
                            max_dynamic_types: None,
                            typed_paths: vec![
                                ("b".to_string(), ColumnType::String),
                                ("a".to_string(), ColumnType::Int(IntType::Int64)),
                            ],
                            skip_paths: vec![],
                            skip_regexps: vec![],
                        }),
                    ),
                ],
                skip_paths: vec![],
                skip_regexps: vec![],
            }),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        // These should be equivalent - order doesn't matter at any level
        assert!(columns_are_equivalent(
            &nested_json_col1,
            &nested_json_col2,
            &[]
        ));
    }

    #[test]
    fn test_columns_are_equivalent_with_nested_types() {
        use crate::framework::core::infrastructure::table::IntType;
        use crate::framework::core::infrastructure::table::{Column, ColumnType, Nested};

        // Test: Nested types with different names but same structure should be equivalent
        // This simulates ClickHouse returning "nested_3" while user code defines "Metadata"
        let col_with_generated_name = Column {
            name: "metadata".to_string(),
            data_type: ColumnType::Nested(Nested {
                name: "nested_3".to_string(), // ClickHouse-generated name
                columns: vec![
                    Column {
                        name: "tags".to_string(),
                        data_type: ColumnType::Array {
                            element_type: Box::new(ColumnType::String),
                            element_nullable: false,
                        },
                        required: true,
                        unique: false,
                        primary_key: false,
                        default: None,
                        annotations: vec![],
                        comment: None,
                        ttl: None,
                        codec: None,
                        materialized: None,
                        alias: None,
                    },
                    Column {
                        name: "priority".to_string(),
                        data_type: ColumnType::Int(IntType::Int64),
                        required: true,
                        unique: false,
                        primary_key: false,
                        default: None,
                        annotations: vec![],
                        comment: None,
                        ttl: None,
                        codec: None,
                        materialized: None,
                        alias: None,
                    },
                ],
                jwt: false,
            }),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        let col_with_user_name = Column {
            name: "metadata".to_string(),
            data_type: ColumnType::Nested(Nested {
                name: "Metadata".to_string(), // User-defined name
                columns: vec![
                    Column {
                        name: "tags".to_string(),
                        data_type: ColumnType::Array {
                            element_type: Box::new(ColumnType::String),
                            element_nullable: false,
                        },
                        required: true,
                        unique: false,
                        primary_key: false,
                        default: None,
                        annotations: vec![],
                        comment: None,
                        ttl: None,
                        codec: None,
                        materialized: None,
                        alias: None,
                    },
                    Column {
                        name: "priority".to_string(),
                        data_type: ColumnType::Int(IntType::Int64),
                        required: true,
                        unique: false,
                        primary_key: false,
                        default: None,
                        annotations: vec![],
                        comment: None,
                        ttl: None,
                        codec: None,
                        materialized: None,
                        alias: None,
                    },
                ],
                jwt: false,
            }),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        // These should be equivalent - name difference doesn't matter if structure matches
        assert!(columns_are_equivalent(
            &col_with_generated_name,
            &col_with_user_name,
            &[]
        ));

        // Test: Different column structures should not be equivalent
        let col_different_structure = Column {
            name: "metadata".to_string(),
            data_type: ColumnType::Nested(Nested {
                name: "Metadata".to_string(),
                columns: vec![Column {
                    name: "tags".to_string(),
                    data_type: ColumnType::Array {
                        element_type: Box::new(ColumnType::String),
                        element_nullable: false,
                    },
                    required: true,
                    unique: false,
                    primary_key: false,
                    default: None,
                    annotations: vec![],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                }], // Missing priority column
                jwt: false,
            }),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        assert!(!columns_are_equivalent(
            &col_with_user_name,
            &col_different_structure,
            &[]
        ));
    }

    #[test]
    fn test_columns_are_equivalent_with_deeply_nested_types() {
        use crate::framework::core::infrastructure::table::{Column, ColumnType, Nested};

        // Test deeply nested structures with different names at each level
        let col_generated = Column {
            name: "metadata".to_string(),
            data_type: ColumnType::Nested(Nested {
                name: "nested_3".to_string(),
                columns: vec![Column {
                    name: "config".to_string(),
                    data_type: ColumnType::Nested(Nested {
                        name: "nested_2".to_string(),
                        columns: vec![Column {
                            name: "settings".to_string(),
                            data_type: ColumnType::Nested(Nested {
                                name: "nested_1".to_string(),
                                columns: vec![
                                    Column {
                                        name: "theme".to_string(),
                                        data_type: ColumnType::String,
                                        required: true,
                                        unique: false,
                                        primary_key: false,
                                        default: None,
                                        annotations: vec![],
                                        comment: None,
                                        ttl: None,
                                        codec: None,
                                        materialized: None,
                                        alias: None,
                                    },
                                    Column {
                                        name: "notifications".to_string(),
                                        data_type: ColumnType::Boolean,
                                        required: true,
                                        unique: false,
                                        primary_key: false,
                                        default: None,
                                        annotations: vec![],
                                        comment: None,
                                        ttl: None,
                                        codec: None,
                                        materialized: None,
                                        alias: None,
                                    },
                                ],
                                jwt: false,
                            }),
                            required: true,
                            unique: false,
                            primary_key: false,
                            default: None,
                            annotations: vec![],
                            comment: None,
                            ttl: None,
                            codec: None,
                            materialized: None,
                            alias: None,
                        }],
                        jwt: false,
                    }),
                    required: true,
                    unique: false,
                    primary_key: false,
                    default: None,
                    annotations: vec![],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                }],
                jwt: false,
            }),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        let col_user = Column {
            name: "metadata".to_string(),
            data_type: ColumnType::Nested(Nested {
                name: "Metadata".to_string(),
                columns: vec![Column {
                    name: "config".to_string(),
                    data_type: ColumnType::Nested(Nested {
                        name: "Config".to_string(),
                        columns: vec![Column {
                            name: "settings".to_string(),
                            data_type: ColumnType::Nested(Nested {
                                name: "Settings".to_string(),
                                columns: vec![
                                    Column {
                                        name: "theme".to_string(),
                                        data_type: ColumnType::String,
                                        required: true,
                                        unique: false,
                                        primary_key: false,
                                        default: None,
                                        annotations: vec![],
                                        comment: None,
                                        ttl: None,
                                        codec: None,
                                        materialized: None,
                                        alias: None,
                                    },
                                    Column {
                                        name: "notifications".to_string(),
                                        data_type: ColumnType::Boolean,
                                        required: true,
                                        unique: false,
                                        primary_key: false,
                                        default: None,
                                        annotations: vec![],
                                        comment: None,
                                        ttl: None,
                                        codec: None,
                                        materialized: None,
                                        alias: None,
                                    },
                                ],
                                jwt: false,
                            }),
                            required: true,
                            unique: false,
                            primary_key: false,
                            default: None,
                            annotations: vec![],
                            comment: None,
                            ttl: None,
                            codec: None,
                            materialized: None,
                            alias: None,
                        }],
                        jwt: false,
                    }),
                    required: true,
                    unique: false,
                    primary_key: false,
                    default: None,
                    annotations: vec![],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                }],
                jwt: false,
            }),
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        // These should be equivalent - name differences at all levels don't matter
        assert!(columns_are_equivalent(&col_generated, &col_user, &[]));
    }

    #[test]
    fn test_columns_are_equivalent_with_codec() {
        use crate::framework::core::infrastructure::table::{Column, ColumnType};

        let base_col = Column {
            name: "data".to_string(),
            data_type: ColumnType::String,
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        // Test 1: Columns with same codec should be equivalent
        let col_with_codec1 = Column {
            codec: Some("ZSTD(3)".to_string()),
            ..base_col.clone()
        };
        let col_with_codec2 = Column {
            codec: Some("ZSTD(3)".to_string()),
            ..base_col.clone()
        };
        assert!(columns_are_equivalent(
            &col_with_codec1,
            &col_with_codec2,
            &[]
        ));

        // Test 2: Columns with different codecs should not be equivalent
        let col_with_different_codec = Column {
            codec: Some("LZ4".to_string()),
            ..base_col.clone()
        };
        assert!(!columns_are_equivalent(
            &col_with_codec1,
            &col_with_different_codec,
            &[]
        ));

        // Test 3: Column with codec vs column without codec should not be equivalent
        assert!(!columns_are_equivalent(&col_with_codec1, &base_col, &[]));

        // Test 4: Columns with codec chains should be detected as different
        let col_with_chain1 = Column {
            codec: Some("Delta, LZ4".to_string()),
            ..base_col.clone()
        };
        let col_with_chain2 = Column {
            codec: Some("Delta, ZSTD".to_string()),
            ..base_col.clone()
        };
        assert!(!columns_are_equivalent(
            &col_with_chain1,
            &col_with_chain2,
            &[]
        ));

        // Test 5: Codec with different compression levels should be detected as different
        let col_zstd3 = Column {
            codec: Some("ZSTD(3)".to_string()),
            ..base_col.clone()
        };
        let col_zstd9 = Column {
            codec: Some("ZSTD(9)".to_string()),
            ..base_col.clone()
        };
        assert!(!columns_are_equivalent(&col_zstd3, &col_zstd9, &[]));

        // Tests 6-8: bare Delta and Gorilla take their width from the column
        // type, so they need a numeric column (ClickHouse rejects them on String).
        let uint32_col = Column {
            data_type: ColumnType::Int(
                crate::framework::core::infrastructure::table::IntType::UInt32,
            ),
            ..base_col.clone()
        };
        let float64_col = Column {
            data_type: ColumnType::Float(FloatType::Float64),
            ..base_col.clone()
        };

        // Test 6: Normalized codec comparison - user "Delta" vs ClickHouse "Delta(4)"
        let col_user_delta = Column {
            codec: Some("Delta".to_string()),
            ..uint32_col.clone()
        };
        let col_ch_delta = Column {
            codec: Some("Delta(4)".to_string()),
            ..uint32_col.clone()
        };
        assert!(columns_are_equivalent(&col_user_delta, &col_ch_delta, &[]));

        // Test 7: Normalized codec comparison - user "Gorilla" vs ClickHouse "Gorilla(8)"
        let col_user_gorilla = Column {
            codec: Some("Gorilla".to_string()),
            ..float64_col.clone()
        };
        let col_ch_gorilla = Column {
            codec: Some("Gorilla(8)".to_string()),
            ..float64_col.clone()
        };
        assert!(columns_are_equivalent(
            &col_user_gorilla,
            &col_ch_gorilla,
            &[]
        ));

        // Test 8: Normalized chain comparison - "Delta, LZ4" vs "Delta(4), LZ4"
        let col_user_chain = Column {
            codec: Some("Delta, LZ4".to_string()),
            ..uint32_col.clone()
        };
        let col_ch_chain = Column {
            codec: Some("Delta(4), LZ4".to_string()),
            ..uint32_col.clone()
        };
        assert!(columns_are_equivalent(&col_user_chain, &col_ch_chain, &[]));
    }

    #[test]
    fn test_columns_are_equivalent_with_materialized() {
        use crate::framework::core::infrastructure::table::{Column, ColumnType};

        let base_col = Column {
            name: "event_date".to_string(),
            data_type: ColumnType::Date,
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        };

        // Test 1: Columns with same materialized expression should be equivalent
        let col_with_mat1 = Column {
            materialized: Some("toDate(timestamp)".to_string()),
            ..base_col.clone()
        };
        let col_with_mat2 = Column {
            materialized: Some("toDate(timestamp)".to_string()),
            ..base_col.clone()
        };
        assert!(columns_are_equivalent(&col_with_mat1, &col_with_mat2, &[]));

        // Test 2: Columns with different materialized expressions should not be equivalent
        let col_with_different_mat = Column {
            materialized: Some("toStartOfMonth(timestamp)".to_string()),
            ..base_col.clone()
        };
        assert!(!columns_are_equivalent(
            &col_with_mat1,
            &col_with_different_mat,
            &[]
        ));

        // Test 3: Column with materialized vs column without materialized should not be equivalent
        assert!(!columns_are_equivalent(&col_with_mat1, &base_col, &[]));

        // Test 4: Two columns without materialized (None) should be equivalent
        let base_col2 = base_col.clone();
        assert!(columns_are_equivalent(&base_col, &base_col2, &[]));

        // Test 5: Adding materialized to a column should be detected as a change
        let col_before = Column {
            materialized: None,
            alias: None,
            ..base_col.clone()
        };
        let col_after = Column {
            materialized: Some("cityHash64(user_id)".to_string()),
            ..base_col.clone()
        };
        assert!(!columns_are_equivalent(&col_before, &col_after, &[]));

        // Test 6: Removing materialized from a column should be detected as a change
        let col_with_mat = Column {
            materialized: Some("cityHash64(user_id)".to_string()),
            ..base_col.clone()
        };
        let col_without_mat = Column {
            materialized: None,
            alias: None,
            ..base_col.clone()
        };
        assert!(!columns_are_equivalent(
            &col_with_mat,
            &col_without_mat,
            &[]
        ));
    }

    #[test]
    fn test_ignore_ttl_operations_with_other_changes() {
        let mut map1 = InfrastructureMap::default();
        let mut map2 = InfrastructureMap::default();

        let mut table_before = super::diff_tests::create_test_table("test", "1.0");
        table_before.table_ttl_setting = Some("ts + toIntervalDay(30)".to_string());

        let mut table_after = table_before.clone();
        table_after.table_ttl_setting = Some("ts + toIntervalDay(90)".to_string());
        table_after.columns.push(Column {
            name: "new_col".to_string(),
            data_type: ColumnType::String,
            required: true,
            unique: false,
            primary_key: false,
            default: None,
            annotations: vec![],
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        });

        map1.tables
            .insert(table_before.id(DEFAULT_DATABASE_NAME), table_before);
        map2.tables
            .insert(table_after.id(DEFAULT_DATABASE_NAME), table_after);

        // With ignore: should NOT see TTL change
        let changes_ignored = map1.diff_with_table_strategy(
            &map2,
            &DefaultTableDiffStrategy,
            false,
            false,
            &[IgnorableOperation::ModifyTableTtl],
        );
        let ttl_ignored = changes_ignored
            .olap_changes
            .iter()
            .filter(|c| matches!(c, OlapChange::Table(TableChange::TtlChanged { .. })))
            .count();
        assert_eq!(ttl_ignored, 0, "TTL should be ignored");

        // Without ignore: should see TTL change
        let changes_not_ignored =
            map1.diff_with_table_strategy(&map2, &DefaultTableDiffStrategy, false, false, &[]);
        let ttl_not_ignored = changes_not_ignored
            .olap_changes
            .iter()
            .filter(|c| matches!(c, OlapChange::Table(TableChange::TtlChanged { .. })))
            .count();
        assert_eq!(ttl_not_ignored, 1, "TTL should be detected");
    }

    fn date_column(required: bool, annotations: Vec<(String, JsonValue)>) -> Column {
        Column {
            name: "recordedAt".to_string(),
            data_type: ColumnType::DateTime { precision: Some(3) },
            required,
            unique: false,
            primary_key: false,
            default: None,
            annotations,
            comment: None,
            ttl: None,
            codec: None,
            materialized: None,
            alias: None,
        }
    }

    fn string_date() -> Vec<(String, JsonValue)> {
        vec![("stringDate".to_string(), serde_json::json!(true))]
    }

    #[test]
    fn string_date_annotation_alone_is_not_a_change() {
        assert!(columns_are_equivalent(
            &date_column(true, vec![]),
            &date_column(true, string_date()),
            &[]
        ));
    }

    #[test]
    fn nullable_string_date_column_is_equivalent() {
        assert!(columns_are_equivalent(
            &date_column(false, vec![]),
            &date_column(false, string_date()),
            &[]
        ));
    }

    #[test]
    fn low_cardinality_annotation_is_still_a_change() {
        let plain = Column {
            data_type: ColumnType::String,
            ..date_column(true, vec![])
        };
        let low_cardinality = Column {
            annotations: vec![("LowCardinality".to_string(), serde_json::json!(true))],
            ..plain.clone()
        };
        assert!(!columns_are_equivalent(&plain, &low_cardinality, &[]));
    }

    #[test]
    fn nested_string_date_field_is_equivalent() {
        use crate::framework::core::infrastructure::table::Nested;

        let nested = |annotations| Column {
            data_type: ColumnType::Nested(Nested {
                name: "events".to_string(),
                columns: vec![date_column(true, annotations)],
                jwt: false,
            }),
            ..date_column(true, vec![])
        };
        assert!(columns_are_equivalent(
            &nested(vec![]),
            &nested(string_date()),
            &[]
        ));
    }
}

#[cfg(test)]
mod diff_sql_resources_tests {
    use super::*;
    use crate::framework::core::infrastructure_map::Change;

    // Helper function to create a test SQL resource
    fn create_sql_resource(name: &str, setup: Vec<&str>, teardown: Vec<&str>) -> SqlResource {
        SqlResource {
            name: name.to_string(),
            database: None,
            source_file: None,
            source_line: None,
            source_column: None,
            setup: setup.iter().map(|s| s.to_string()).collect(),
            teardown: teardown.iter().map(|s| s.to_string()).collect(),
            pulls_data_from: vec![],
            pushes_data_to: vec![],
        }
    }

    #[test]
    fn test_no_changes_empty() {
        let self_resources = HashMap::new();
        let target_resources = HashMap::new();
        let mut olap_changes = Vec::new();

        InfrastructureMap::diff_sql_resources(
            &self_resources,
            &target_resources,
            &mut olap_changes,
        );
        assert!(olap_changes.is_empty());
    }

    #[test]
    fn test_no_changes_identical() {
        let resource1 = create_sql_resource("res1", vec!["setup1"], vec!["teardown1"]);
        let mut self_resources = HashMap::new();
        self_resources.insert(resource1.name.clone(), resource1.clone());

        let mut target_resources = HashMap::new();
        target_resources.insert(resource1.name.clone(), resource1);

        let mut olap_changes = Vec::new();
        InfrastructureMap::diff_sql_resources(
            &self_resources,
            &target_resources,
            &mut olap_changes,
        );
        assert!(olap_changes.is_empty());
    }

    #[test]
    fn test_add_resource() {
        let self_resources = HashMap::new();
        let resource1 = create_sql_resource("res1", vec!["setup1"], vec!["teardown1"]);
        let mut target_resources = HashMap::new();
        target_resources.insert(resource1.name.clone(), resource1.clone());

        let mut olap_changes = Vec::new();
        InfrastructureMap::diff_sql_resources(
            &self_resources,
            &target_resources,
            &mut olap_changes,
        );

        assert_eq!(olap_changes.len(), 1);
        match &olap_changes[0] {
            OlapChange::SqlResource(Change::Added(res)) => {
                assert_eq!(res.name, "res1");
            }
            _ => panic!("Expected Added change"),
        }
    }

    #[test]
    fn test_remove_resource() {
        let resource1 = create_sql_resource("res1", vec!["setup1"], vec!["teardown1"]);
        let mut self_resources = HashMap::new();
        self_resources.insert(resource1.name.clone(), resource1.clone());

        let target_resources = HashMap::new();
        let mut olap_changes = Vec::new();
        InfrastructureMap::diff_sql_resources(
            &self_resources,
            &target_resources,
            &mut olap_changes,
        );

        assert_eq!(olap_changes.len(), 1);
        match &olap_changes[0] {
            OlapChange::SqlResource(Change::Removed(res)) => {
                assert_eq!(res.name, "res1");
            }
            _ => panic!("Expected Removed change"),
        }
    }

    #[test]
    fn test_update_resource_setup() {
        let before_resource = create_sql_resource("res1", vec!["old_setup"], vec!["teardown1"]);
        let after_resource = create_sql_resource("res1", vec!["new_setup"], vec!["teardown1"]);

        let mut self_resources = HashMap::new();
        self_resources.insert(before_resource.name.clone(), before_resource.clone());

        let mut target_resources = HashMap::new();
        target_resources.insert(after_resource.name.clone(), after_resource.clone());

        let mut olap_changes = Vec::new();
        InfrastructureMap::diff_sql_resources(
            &self_resources,
            &target_resources,
            &mut olap_changes,
        );

        assert_eq!(olap_changes.len(), 1);
        match &olap_changes[0] {
            OlapChange::SqlResource(Change::Updated { before, after }) => {
                assert_eq!(before.name, "res1");
                assert_eq!(after.name, "res1");
                assert_eq!(before.setup, vec!["old_setup"]);
                assert_eq!(after.setup, vec!["new_setup"]);
                assert_eq!(before.teardown, vec!["teardown1"]);
                assert_eq!(after.teardown, vec!["teardown1"]);
            }
            _ => panic!("Expected Updated change"),
        }
    }

    #[test]
    fn test_update_resource_teardown() {
        let before_resource = create_sql_resource("res1", vec!["setup1"], vec!["old_teardown"]);
        let after_resource = create_sql_resource("res1", vec!["setup1"], vec!["new_teardown"]);

        let mut self_resources = HashMap::new();
        self_resources.insert(before_resource.name.clone(), before_resource.clone());

        let mut target_resources = HashMap::new();
        target_resources.insert(after_resource.name.clone(), after_resource.clone());

        let mut olap_changes = Vec::new();
        InfrastructureMap::diff_sql_resources(
            &self_resources,
            &target_resources,
            &mut olap_changes,
        );

        assert_eq!(olap_changes.len(), 1);
        match &olap_changes[0] {
            OlapChange::SqlResource(Change::Updated { before, after }) => {
                assert_eq!(before.name, "res1");
                assert_eq!(after.name, "res1");
                assert_eq!(before.setup, vec!["setup1"]);
                assert_eq!(after.setup, vec!["setup1"]);
                assert_eq!(before.teardown, vec!["old_teardown"]);
                assert_eq!(after.teardown, vec!["new_teardown"]);
            }
            _ => panic!("Expected Updated change"),
        }
    }

    #[test]
    fn test_multiple_changes() {
        let res1_before = create_sql_resource("res1", vec!["setup1"], vec!["teardown1"]); // Unchanged
        let res2_before = create_sql_resource("res2", vec!["old_setup2"], vec!["teardown2"]); // Updated
        let res3_before = create_sql_resource("res3", vec!["setup3"], vec!["teardown3"]); // Removed

        let mut self_resources = HashMap::new();
        self_resources.insert(res1_before.name.clone(), res1_before.clone());
        self_resources.insert(res2_before.name.clone(), res2_before.clone());
        self_resources.insert(res3_before.name.clone(), res3_before.clone());

        let res1_after = create_sql_resource("res1", vec!["setup1"], vec!["teardown1"]); // Unchanged
        let res2_after = create_sql_resource("res2", vec!["new_setup2"], vec!["teardown2"]); // Updated
        let res4_after = create_sql_resource("res4", vec!["setup4"], vec!["teardown4"]); // Added

        let mut target_resources = HashMap::new();
        target_resources.insert(res1_after.name.clone(), res1_after.clone());
        target_resources.insert(res2_after.name.clone(), res2_after.clone());
        target_resources.insert(res4_after.name.clone(), res4_after.clone());

        let mut olap_changes = Vec::new();
        InfrastructureMap::diff_sql_resources(
            &self_resources,
            &target_resources,
            &mut olap_changes,
        );

        assert_eq!(olap_changes.len(), 3); // 1 Update, 1 Remove, 1 Add

        let mut update_found = false;
        let mut remove_found = false;
        let mut add_found = false;

        for change in &olap_changes {
            match change {
                OlapChange::SqlResource(Change::Updated { before, after }) => {
                    assert_eq!(before.name, "res2");
                    assert_eq!(after.name, "res2");
                    assert_eq!(before.setup, vec!["old_setup2"]);
                    assert_eq!(after.setup, vec!["new_setup2"]);
                    update_found = true;
                }
                OlapChange::SqlResource(Change::Removed(res)) => {
                    assert_eq!(res.name, "res3");
                    remove_found = true;
                }
                OlapChange::SqlResource(Change::Added(res)) => {
                    assert_eq!(res.name, "res4");
                    add_found = true;
                }
                _ => panic!("Unexpected OlapChange variant"),
            }
        }

        assert!(update_found, "Update change not found");
        assert!(remove_found, "Remove change not found");
        assert!(add_found, "Add change not found");
    }

    #[test]
    fn test_update_materialized_view_emits_only_sql_resource_update() {
        use crate::framework::core::infrastructure::InfrastructureSignature;

        // Note: MV population is no longer triggered by SqlResource diff.
        // Library-generated MVs are now emitted as structured MaterializedView types.
        // Old SqlResource MVs are converted by normalize() to MaterializedView.
        // Population is handled by diff_materialized_views().

        let mv_before = SqlResource {
            name: "events_summary_mv".to_string(),
            database: None,
            source_file: None,
            source_line: None,
            source_column: None,
            setup: vec!["CREATE MATERIALIZED VIEW events_summary_mv TO events_summary_table AS SELECT id, name FROM events".to_string()],
            teardown: vec!["DROP VIEW events_summary_mv".to_string()],
            pulls_data_from: vec![InfrastructureSignature::Table {
                id: "events".to_string(),
            }],
            pushes_data_to: vec![InfrastructureSignature::Table {
                id: "events_summary_table".to_string(),
            }],
        };

        let mv_after = SqlResource {
            name: "events_summary_mv".to_string(),
            database: None,
            source_file: None,
            source_line: None,
            source_column: None,
            setup: vec!["CREATE MATERIALIZED VIEW events_summary_mv TO events_summary_table AS SELECT id, name, timestamp FROM events".to_string()],
            teardown: vec!["DROP VIEW events_summary_mv".to_string()],
            pulls_data_from: vec![InfrastructureSignature::Table {
                id: "events".to_string(),
            }],
            pushes_data_to: vec![InfrastructureSignature::Table {
                id: "events_summary_table".to_string(),
            }],
        };

        let mut self_resources = HashMap::new();
        self_resources.insert(mv_before.name.clone(), mv_before.clone());

        let mut target_resources = HashMap::new();
        target_resources.insert(mv_after.name.clone(), mv_after.clone());

        let mut olap_changes = Vec::new();

        InfrastructureMap::diff_sql_resources(
            &self_resources,
            &target_resources,
            &mut olap_changes,
        );

        // Only the Update change is expected - population is handled elsewhere
        assert_eq!(olap_changes.len(), 1);

        match &olap_changes[0] {
            OlapChange::SqlResource(Change::Updated { before, after }) => {
                assert_eq!(before.name, "events_summary_mv");
                assert_eq!(after.name, "events_summary_mv");
                assert!(before.setup[0].contains("SELECT id, name FROM"));
                assert!(after.setup[0].contains("SELECT id, name, timestamp FROM"));
            }
            _ => panic!("Expected Updated change, got {:?}", olap_changes[0]),
        }
    }
}

#[cfg(test)]
mod diff_view_tests {
    use super::*;
    use crate::framework::core::infrastructure::view::{Dmv1View, ViewType};
    use crate::framework::versions::Version;

    // Helper function to create a test view
    fn create_test_view(name: &str, version_str: &str, source_table: &str) -> Dmv1View {
        let version = Version::from_string(version_str.to_string());
        Dmv1View {
            name: name.to_string(),
            version: version.clone(),
            view_type: ViewType::TableAlias {
                // Defaulting to TableAlias for simplicity
                source_table_name: source_table.to_string(),
            },
            // Assuming View struct does not store source_primitive directly based on previous reads
        }
    }

    #[test]
    fn test_diff_view_no_changes() {
        let mut map1 = InfrastructureMap::default();
        let mut map2 = InfrastructureMap::default();
        let view = create_test_view("view1", "1.0", "table1");
        map1.dmv1_views.insert(view.id(), view.clone());
        map2.dmv1_views.insert(view.id(), view);

        let changes =
            map1.diff_with_table_strategy(&map2, &DefaultTableDiffStrategy, true, false, &[]);
        assert!(changes.olap_changes.is_empty(), "Expected no OLAP changes");
    }

    #[test]
    fn test_diff_view_add() {
        let map1 = InfrastructureMap::default(); // Before state (empty)
        let mut map2 = InfrastructureMap::default(); // After state
        let view = create_test_view("view1", "1.0", "table1");
        map2.dmv1_views.insert(view.id(), view.clone());

        let changes =
            map1.diff_with_table_strategy(&map2, &DefaultTableDiffStrategy, true, false, &[]);
        assert_eq!(changes.olap_changes.len(), 1, "Expected one OLAP change");
        match &changes.olap_changes[0] {
            OlapChange::Dmv1View(Change::Added(v)) => {
                assert_eq!(**v, view, "Added view does not match")
            }
            _ => panic!("Expected Dmv1View Added change"),
        }
    }

    #[test]
    fn test_diff_view_remove() {
        let mut map1 = InfrastructureMap::default(); // Before state
        let map2 = InfrastructureMap::default(); // After state (empty)
        let view = create_test_view("view1", "1.0", "table1");
        map1.dmv1_views.insert(view.id(), view.clone());

        let changes =
            map1.diff_with_table_strategy(&map2, &DefaultTableDiffStrategy, true, false, &[]);
        assert_eq!(changes.olap_changes.len(), 1, "Expected one OLAP change");
        match &changes.olap_changes[0] {
            OlapChange::Dmv1View(Change::Removed(v)) => {
                assert_eq!(**v, view, "Removed view does not match")
            }
            _ => panic!("Expected Dmv1View Removed change"),
        }
    }

    #[test]
    fn test_diff_view_update() {
        let mut map1 = InfrastructureMap::default(); // Before state
        let mut map2 = InfrastructureMap::default(); // After state
        let view_before = create_test_view("view1", "1.0", "table1");
        // Create a view with the same ID (name + version) but different properties
        let mut view_after = create_test_view("view1", "1.0", "table1");
        view_after.view_type = ViewType::TableAlias {
            // Change view_type detail
            source_table_name: "table2".to_string(),
        };

        // Ensure IDs are the same before insertion
        assert_eq!(
            view_before.id(),
            view_after.id(),
            "Test setup error: IDs should be the same for update test"
        );

        map1.dmv1_views
            .insert(view_before.id(), view_before.clone());
        map2.dmv1_views.insert(view_after.id(), view_after.clone());

        let changes =
            map1.diff_with_table_strategy(&map2, &DefaultTableDiffStrategy, true, false, &[]);
        assert_eq!(changes.olap_changes.len(), 1, "Expected one OLAP change");
        match &changes.olap_changes[0] {
            OlapChange::Dmv1View(Change::Updated { before, after }) => {
                assert_eq!(**before, view_before, "Before view does not match");
                assert_eq!(**after, view_after, "After view does not match");
                assert_eq!(before.name, after.name, "Name should NOT have changed");
                assert_eq!(
                    before.version, after.version,
                    "Version should NOT have changed"
                );
                assert_ne!(
                    before.view_type, after.view_type,
                    "ViewType should have changed"
                );
            }
            _ => panic!("Expected Dmv1View Updated change"),
        }
    }
}

#[cfg(test)]
mod infra_map_serialization_tests {
    use super::*;

    #[test]
    fn test_mask_credentials_for_json_export() {
        let mut map = InfrastructureMap::default();

        // Add S3Queue table with credentials
        let s3queue_table = Table {
            name: "s3queue_test".to_string(),
            engine: ClickhouseEngine::S3Queue {
                s3_path: "s3://bucket/path".to_string(),
                format: "JSONEachRow".to_string(),
                compression: None,
                headers: None,
                aws_access_key_id: Some("AKIAIOSFODNN7EXAMPLE".to_string()),
                aws_secret_access_key: Some("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".to_string()),
            },
            columns: vec![],
            order_by: OrderBy::Fields(vec![]),
            partition_by: None,
            sample_by: None,
            version: None,
            table_settings: None,
            table_ttl_setting: None,
            cluster_name: None,
            primary_key_expression: None,
            engine_params_hash: None,
            table_settings_hash: None,
            indexes: vec![],
            projections: vec![],
            metadata: None,
            source_primitive: PrimitiveSignature {
                name: "s3queue_test".to_string(),
                primitive_type: PrimitiveTypes::DataModel,
            },
            life_cycle: LifeCycle::FullyManaged,
            database: None,
            seed_filter: Default::default(),
        };

        let mut kafka_settings = std::collections::HashMap::new();
        kafka_settings.insert("kafka_sasl_password".to_string(), "secret123".to_string());
        kafka_settings.insert("kafka_sasl_username".to_string(), "user".to_string());
        kafka_settings.insert("kafka_num_consumers".to_string(), "2".to_string());

        let kafka_table = Table {
            name: "kafka_test".to_string(),
            engine: ClickhouseEngine::Kafka {
                broker_list: "kafka:9092".to_string(),
                topic_list: "events".to_string(),
                group_name: "consumer".to_string(),
                format: "JSONEachRow".to_string(),
            },
            columns: vec![],
            order_by: OrderBy::Fields(vec![]),
            partition_by: None,
            sample_by: None,
            version: None,
            table_settings: Some(kafka_settings),
            table_ttl_setting: None,
            cluster_name: None,
            primary_key_expression: None,
            engine_params_hash: None,
            table_settings_hash: None,
            indexes: vec![],
            projections: vec![],
            metadata: None,
            source_primitive: PrimitiveSignature {
                name: "kafka_test".to_string(),
                primitive_type: PrimitiveTypes::DataModel,
            },
            life_cycle: LifeCycle::FullyManaged,
            database: None,
            seed_filter: Default::default(),
        };

        map.tables.insert("s3queue_test".to_string(), s3queue_table);
        map.tables.insert("kafka_test".to_string(), kafka_table);

        let masked_map = map.mask_credentials_for_json_export();

        let s3queue = masked_map.tables.get("s3queue_test").unwrap();
        if let ClickhouseEngine::S3Queue {
            aws_access_key_id,
            aws_secret_access_key,
            ..
        } = &s3queue.engine
        {
            assert_eq!(aws_access_key_id.as_deref(), Some("[HIDDEN]"));
            assert_eq!(aws_secret_access_key.as_deref(), Some("[HIDDEN]"));
        } else {
            panic!("Expected S3Queue engine");
        }

        let kafka = masked_map.tables.get("kafka_test").unwrap();
        let settings = kafka.table_settings.as_ref().unwrap();
        assert_eq!(settings.get("kafka_sasl_password").unwrap(), "[HIDDEN]");
        assert_eq!(settings.get("kafka_sasl_username").unwrap(), "[HIDDEN]");
        assert_eq!(settings.get("kafka_num_consumers").unwrap(), "2");
    }

    #[test]
    fn test_ignore_string_low_cardinality_differences_integration() {
        use crate::framework::core::infrastructure::table::{
            Column, ColumnType, IntType, OrderBy, Table,
        };
        use crate::framework::core::partial_infrastructure_map::LifeCycle;
        use crate::framework::versions::Version;
        use crate::infrastructure::olap::clickhouse::queries::ClickhouseEngine;
        use crate::infrastructure::olap::clickhouse::IgnorableOperation;

        let table_with_low_cardinality = Table {
            name: "test_table".to_string(),
            database: None,
            cluster_name: None,
            columns: vec![
                Column {
                    name: "id".to_string(),
                    data_type: ColumnType::String,
                    required: true,
                    unique: false,
                    primary_key: true,
                    default: None,
                    annotations: vec![("LowCardinality".to_string(), serde_json::json!(true))],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                },
                Column {
                    name: "name".to_string(),
                    data_type: ColumnType::String,
                    required: true,
                    unique: false,
                    primary_key: false,
                    default: None,
                    annotations: vec![],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                },
            ],
            order_by: OrderBy::Fields(vec!["id".to_string()]),
            partition_by: None,
            sample_by: None,
            engine: ClickhouseEngine::MergeTree,
            version: Some(Version::from_string("1.0.0".to_string())),
            source_primitive: PrimitiveSignature {
                name: "test".to_string(),
                primitive_type: PrimitiveTypes::DataModel,
            },
            metadata: None,
            life_cycle: LifeCycle::FullyManaged,
            engine_params_hash: None,
            table_settings_hash: None,
            table_settings: None,
            indexes: vec![],
            projections: vec![],
            table_ttl_setting: None,
            primary_key_expression: None,
            seed_filter: Default::default(),
        };

        let table_without_low_cardinality = Table {
            name: "test_table".to_string(),
            database: None,
            cluster_name: None,
            columns: vec![
                Column {
                    name: "id".to_string(),
                    data_type: ColumnType::String,
                    required: true,
                    unique: false,
                    primary_key: true,
                    default: None,
                    annotations: vec![],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                },
                Column {
                    name: "name".to_string(),
                    data_type: ColumnType::String,
                    required: true,
                    unique: false,
                    primary_key: false,
                    default: None,
                    annotations: vec![],
                    comment: None,
                    ttl: None,
                    codec: None,
                    materialized: None,
                    alias: None,
                },
            ],
            order_by: OrderBy::Fields(vec!["id".to_string()]),
            partition_by: None,
            sample_by: None,
            engine: ClickhouseEngine::MergeTree,
            version: Some(Version::from_string("1.0.0".to_string())),
            source_primitive: PrimitiveSignature {
                name: "test".to_string(),
                primitive_type: PrimitiveTypes::DataModel,
            },
            metadata: None,
            life_cycle: LifeCycle::FullyManaged,
            engine_params_hash: None,
            table_settings_hash: None,
            table_settings: None,
            indexes: vec![],
            projections: vec![],
            table_ttl_setting: None,
            primary_key_expression: None,
            seed_filter: Default::default(),
        };

        // Test 1: Without ignore flag, should detect difference
        let diff_without_ignore = compute_table_columns_diff(
            &table_with_low_cardinality,
            &table_without_low_cardinality,
            &[],
        );
        assert_eq!(
            diff_without_ignore.len(),
            1,
            "Expected one column change without ignore flag"
        );

        // Test 2: With ignore flag, should detect no difference
        let ignore_ops = vec![IgnorableOperation::IgnoreStringLowCardinalityDifferences];
        let diff_with_ignore = compute_table_columns_diff(
            &table_with_low_cardinality,
            &table_without_low_cardinality,
            &ignore_ops,
        );
        assert_eq!(
            diff_with_ignore.len(),
            0,
            "Expected no column changes with ignore flag"
        );

        // Test 3: Test with columns_are_equivalent directly
        assert!(!columns_are_equivalent(
            &table_with_low_cardinality.columns[0],
            &table_without_low_cardinality.columns[0],
            &[]
        ));
        assert!(columns_are_equivalent(
            &table_with_low_cardinality.columns[0],
            &table_without_low_cardinality.columns[0],
            &ignore_ops
        ));

        // Test 4: Ensure other differences are still detected
        let mut table_with_different_type = table_without_low_cardinality.clone();
        table_with_different_type.columns[0].data_type = ColumnType::Int(IntType::Int64);

        let diff_different_type = compute_table_columns_diff(
            &table_with_low_cardinality,
            &table_with_different_type,
            &ignore_ops,
        );
        assert_eq!(
            diff_different_type.len(),
            1,
            "Should still detect actual type differences even with ignore flag"
        );
    }
}
#[cfg(test)]
mod normalize_tests {
    use super::*;
    use crate::framework::core::infrastructure::sql_resource::SqlResource;
    use crate::framework::core::infrastructure::InfrastructureSignature;

    #[test]
    fn migrates_refreshable_sql_resource() {
        let resource = SqlResource {
            name: "mv".to_string(),
            database: None,
            source_file: None,
            source_line: None,
            source_column: None,
            setup: vec![
                "CREATE MATERIALIZED VIEW IF NOT EXISTS mv REFRESH EVERY 1 DAY OFFSET 10 HOUR TO t AS SELECT a FROM s".to_string(),
            ],
            teardown: vec!["DROP VIEW IF EXISTS mv".to_string()],
            pulls_data_from: vec![],
            pushes_data_to: vec![],
        };
        let mv = InfrastructureMap::try_migrate_sql_resource_to_mv(&resource, "local")
            .expect("refreshable MV should migrate");
        assert_eq!(mv.target_table, "t");
        assert!(mv.refresh.is_some());
    }

    #[test]
    fn migrated_sql_resource_keeps_unmodelled_refresh_in_ddl() {
        for clause in [
            "REFRESH EVERY 1 HOUR DEPENDS ON other_mv",
            // The server accepts mixed calendar and clock units for AFTER.
            "REFRESH AFTER 1 MONTH 1 DAY",
        ] {
            let resource = SqlResource {
                name: "mv".to_string(),
                database: None,
                source_file: None,
                source_line: None,
                source_column: None,
                setup: vec![format!(
                    "CREATE MATERIALIZED VIEW IF NOT EXISTS mv {clause} TO t AS SELECT a FROM s"
                )],
                teardown: vec!["DROP VIEW IF EXISTS mv".to_string()],
                pulls_data_from: vec![],
                pushes_data_to: vec![],
            };
            let mv = InfrastructureMap::try_migrate_sql_resource_to_mv(&resource, "local")
                .expect("an unmodelled refresh clause still migrates");
            let sql = mv.to_create_sql();
            assert!(
                sql.contains(&format!("{clause} TO")),
                "clause lost from: {sql}"
            );
            assert!(
                !sql.contains("EVERY 0 SECOND"),
                "placeholder rendered: {sql}"
            );
        }
    }

    fn mv_resource(setup: &str) -> SqlResource {
        SqlResource {
            name: "mv".to_string(),
            database: None,
            source_file: None,
            source_line: None,
            source_column: None,
            setup: vec![setup.to_string()],
            teardown: vec!["DROP VIEW IF EXISTS mv".to_string()],
            pulls_data_from: vec![],
            pushes_data_to: vec![],
        }
    }

    fn assert_sqlparser_rejects(sql: &str) {
        use crate::infrastructure::olap::clickhouse::sql_parser::parse_create_materialized_view;
        assert!(
            parse_create_materialized_view(sql).is_err(),
            "fixture must exercise the fallback, but sqlparser accepted: {sql}"
        );
    }

    #[test]
    fn migrates_mv_whose_select_sqlparser_rejects() {
        use crate::framework::core::infrastructure::refresh::{
            IntervalUnit, RefreshInterval, RefreshKind, RefreshSchedule,
        };
        let sql = "CREATE MATERIALIZED VIEW IF NOT EXISTS mv REFRESH EVERY 1 DAY OFFSET 10 HOUR TO t AS SELECT a.id, tuple(1, 2).2 AS second FROM src AS a LEFT JOIN other AS p FINAL ON a.id = p.id";
        assert_sqlparser_rejects(sql);
        let mv = InfrastructureMap::try_migrate_sql_resource_to_mv(&mv_resource(sql), "local")
            .expect("library-shaped MV should migrate without sqlparser");
        assert_eq!(mv.name, "mv");
        assert_eq!(mv.target_table, "t");
        assert_eq!(mv.target_database, None);
        assert_eq!(
            mv.refresh,
            Some(RefreshSchedule {
                kind: RefreshKind::Every,
                interval: RefreshInterval {
                    value: 1,
                    unit: IntervalUnit::Day,
                },
                offset: Some(RefreshInterval {
                    value: 10,
                    unit: IntervalUnit::Hour,
                }),
                randomize_for: None,
                append: false,
                unmodelled: None,
            })
        );
        let select = sql.split_once("TO t AS ").unwrap().1;
        assert!(select.starts_with("SELECT a.id"));
        assert_eq!(mv.select_sql, select);
        assert!(mv.source_tables.contains(&"src".to_string()));
        assert!(mv.source_tables.contains(&"other".to_string()));
    }

    #[test]
    fn migrates_incremental_mv_whose_select_sqlparser_rejects() {
        let sql = "CREATE MATERIALIZED VIEW IF NOT EXISTS mv TO t AS SELECT a.id, tuple(1, 2).2 AS second FROM src AS a LEFT JOIN other AS p FINAL ON a.id = p.id";
        assert_sqlparser_rejects(sql);
        let mv = InfrastructureMap::try_migrate_sql_resource_to_mv(&mv_resource(sql), "local")
            .expect("library-shaped MV should migrate without sqlparser");
        assert_eq!(mv.target_table, "t");
        assert_eq!(mv.refresh, None);
        assert_eq!(mv.select_sql, sql.split_once("TO t AS ").unwrap().1);
        assert!(mv.source_tables.contains(&"src".to_string()));
        assert!(mv.source_tables.contains(&"other".to_string()));
    }

    #[test]
    fn fallback_handles_qualified_backticked_names() {
        let sql = "CREATE MATERIALIZED VIEW IF NOT EXISTS `db`.`mv` TO `db`.`t` AS SELECT 'x AS y' AS a, t.2 AS b FROM `db`.`s` AS t FINAL";
        assert_sqlparser_rejects(sql);
        let mv = InfrastructureMap::try_migrate_sql_resource_to_mv(&mv_resource(sql), "local")
            .expect("library-shaped MV should migrate without sqlparser");
        assert_eq!(mv.target_table, "t");
        assert_eq!(mv.target_database.as_deref(), Some("db"));
        assert!(
            mv.select_sql.starts_with("SELECT 'x AS y' AS a"),
            "select was: {}",
            mv.select_sql
        );
        assert_eq!(mv.source_tables, vec!["s".to_string()]);

        // The names match what the sqlparser path reads from the same header.
        let parseable = "CREATE MATERIALIZED VIEW IF NOT EXISTS `db`.`mv` TO `db`.`t` AS SELECT a FROM `db`.`s`";
        let parsed =
            InfrastructureMap::try_migrate_sql_resource_to_mv(&mv_resource(parseable), "local")
                .expect("parseable MV migrates");
        assert_eq!(parsed.target_table, mv.target_table);
        assert_eq!(parsed.target_database, mv.target_database);
        assert_eq!(parsed.source_tables, mv.source_tables);
    }

    #[test]
    fn fallback_without_select_returns_none() {
        let sql = "CREATE MATERIALIZED VIEW IF NOT EXISTS mv TO t";
        assert_sqlparser_rejects(sql);
        assert!(
            InfrastructureMap::try_migrate_sql_resource_to_mv(&mv_resource(sql), "local").is_none()
        );
    }

    #[test]
    fn multi_statement_refresh_resource_not_migrated() {
        let resource = SqlResource {
            name: "mv".to_string(),
            database: None,
            source_file: None,
            source_line: None,
            source_column: None,
            setup: vec![
                "DROP VIEW IF EXISTS mv".to_string(),
                "CREATE MATERIALIZED VIEW IF NOT EXISTS mv REFRESH EVERY 1 DAY TO t AS SELECT a FROM s".to_string(),
            ],
            teardown: vec!["DROP VIEW IF EXISTS mv".to_string()],
            pulls_data_from: vec![],
            pushes_data_to: vec![],
        };
        assert!(InfrastructureMap::try_migrate_sql_resource_to_mv(&resource, "local").is_none());
    }

    #[test]
    fn test_normalize_converts_materialized_view_sql_resource() {
        let mut map = InfrastructureMap::default();

        // Add an old-style SqlResource that's actually a materialized view
        let mv_sql_resource = SqlResource {
            name: "events_summary_mv".to_string(),
            database: None,
            source_file: Some("app/sql/events.ts".to_string()),
            source_line: None,
            source_column: None,
            setup: vec![
                "CREATE MATERIALIZED VIEW IF NOT EXISTS events_summary_mv TO events_summary AS SELECT user_id, count(*) as cnt FROM events GROUP BY user_id".to_string(),
            ],
            teardown: vec!["DROP VIEW IF EXISTS events_summary_mv".to_string()],
            pulls_data_from: vec![InfrastructureSignature::Table {
                id: "events".to_string(),
            }],
            pushes_data_to: vec![InfrastructureSignature::Table {
                id: "events_summary".to_string(),
            }],
        };

        map.sql_resources
            .insert("events_summary_mv".to_string(), mv_sql_resource);

        // Normalize should convert this to a MaterializedView
        let normalized = map.normalize();

        // SqlResource should be removed
        assert!(
            normalized.sql_resources.is_empty(),
            "SqlResource should have been removed"
        );

        // MaterializedView should be added
        assert_eq!(
            normalized.materialized_views.len(),
            1,
            "Should have one materialized view"
        );

        let mv = normalized
            .materialized_views
            .values()
            .next()
            .expect("Should have a materialized view");
        assert_eq!(mv.name, "events_summary_mv");
        assert_eq!(mv.target_table, "events_summary");
        assert!(mv.select_sql.contains("SELECT user_id"));
        assert_eq!(
            mv.metadata
                .as_ref()
                .and_then(|m| m.source.as_ref())
                .map(|s| s.file.clone()),
            Some("app/sql/events.ts".to_string())
        );
    }

    #[test]
    fn test_normalize_converts_view_sql_resource() {
        let mut map = InfrastructureMap::default();

        // Add an old-style SqlResource that's actually a view
        let view_sql_resource = SqlResource {
            name: "active_users".to_string(),
            database: None,
            source_file: Some("app/sql/views.ts".to_string()),
            source_line: None,
            source_column: None,
            setup: vec![
                "CREATE VIEW IF NOT EXISTS active_users AS SELECT * FROM users WHERE status = 'active'"
                    .to_string(),
            ],
            teardown: vec!["DROP VIEW IF EXISTS active_users".to_string()],
            pulls_data_from: vec![InfrastructureSignature::Table {
                id: "users".to_string(),
            }],
            pushes_data_to: vec![],
        };

        map.sql_resources
            .insert("active_users".to_string(), view_sql_resource);

        // Normalize should convert this to a View
        let normalized = map.normalize();

        // SqlResource should be removed
        assert!(
            normalized.sql_resources.is_empty(),
            "SqlResource should have been removed"
        );

        // View should be added
        assert_eq!(normalized.views.len(), 1, "Should have one view");

        let view = normalized
            .views
            .values()
            .next()
            .expect("Should have a view");
        assert_eq!(view.name, "active_users");
        assert!(view.select_sql.contains("SELECT * FROM users"));
        assert_eq!(
            view.metadata
                .as_ref()
                .and_then(|m| m.source.as_ref())
                .map(|s| s.file.clone()),
            Some("app/sql/views.ts".to_string())
        );
    }

    #[test]
    fn test_normalize_preserves_non_view_sql_resources() {
        let mut map = InfrastructureMap::default();

        // Add an SqlResource that's not a view (e.g., custom DDL)
        let custom_sql_resource = SqlResource {
            name: "custom_function".to_string(),
            database: None,
            source_file: None,
            source_line: None,
            source_column: None,
            setup: vec!["CREATE FUNCTION my_func AS () -> 42".to_string()],
            teardown: vec!["DROP FUNCTION my_func".to_string()],
            pulls_data_from: vec![],
            pushes_data_to: vec![],
        };

        map.sql_resources
            .insert("custom_function".to_string(), custom_sql_resource);

        // Normalize should NOT convert this
        let normalized = map.normalize();

        // SqlResource should remain
        assert_eq!(
            normalized.sql_resources.len(),
            1,
            "Custom function SqlResource should be preserved"
        );
        assert!(
            normalized.materialized_views.is_empty(),
            "Should not have materialized views"
        );
        assert!(normalized.views.is_empty(), "Should not have views");
    }

    #[test]
    fn test_normalize_requires_matching_teardown() {
        let mut map = InfrastructureMap::default();

        // Add an SqlResource that looks like a MV but has wrong teardown
        // This should NOT be converted
        let wrong_teardown = SqlResource {
            name: "fake_mv".to_string(),
            database: None,
            source_file: None,
            source_line: None,
            source_column: None,
            setup: vec![
                "CREATE MATERIALIZED VIEW IF NOT EXISTS fake_mv TO target AS SELECT * FROM source"
                    .to_string(),
            ],
            // Wrong teardown - not library-generated
            teardown: vec!["DROP TABLE fake_mv".to_string()],
            pulls_data_from: vec![],
            pushes_data_to: vec![],
        };

        map.sql_resources
            .insert("fake_mv".to_string(), wrong_teardown);

        // Normalize should NOT convert this because teardown doesn't match
        let normalized = map.normalize();

        assert_eq!(
            normalized.sql_resources.len(),
            1,
            "SqlResource with wrong teardown should be preserved"
        );
        assert!(
            normalized.materialized_views.is_empty(),
            "Should not convert MV with wrong teardown"
        );
    }

    #[test]
    fn test_normalize_requires_exact_prefix() {
        let mut map = InfrastructureMap::default();

        // Add an SqlResource with lowercase CREATE (not library-generated)
        let lowercase_sql = SqlResource {
            name: "lowercase_mv".to_string(),
            database: None,
            source_file: None,
            source_line: None,
            source_column: None,
            setup: vec![
                "create materialized view if not exists lowercase_mv TO target AS SELECT * FROM source"
                    .to_string(),
            ],
            teardown: vec!["DROP VIEW IF EXISTS lowercase_mv".to_string()],
            pulls_data_from: vec![],
            pushes_data_to: vec![],
        };

        map.sql_resources
            .insert("lowercase_mv".to_string(), lowercase_sql);

        // Normalize should NOT convert this because it doesn't match the exact library format
        let normalized = map.normalize();

        assert_eq!(
            normalized.sql_resources.len(),
            1,
            "SqlResource with lowercase SQL should be preserved"
        );
        assert!(
            normalized.materialized_views.is_empty(),
            "Should not convert MV with lowercase prefix"
        );
    }

    #[test]
    fn test_normalize_requires_single_statement() {
        let mut map = InfrastructureMap::default();

        // Add an SqlResource with multiple setup statements (not library-generated)
        let multi_setup = SqlResource {
            name: "multi_mv".to_string(),
            database: None,
            source_file: None,
            source_line: None,
            source_column: None,
            setup: vec![
                "CREATE MATERIALIZED VIEW IF NOT EXISTS multi_mv TO target AS SELECT * FROM source"
                    .to_string(),
                "INSERT INTO target SELECT * FROM source".to_string(), // extra statement
            ],
            teardown: vec!["DROP VIEW IF EXISTS multi_mv".to_string()],
            pulls_data_from: vec![],
            pushes_data_to: vec![],
        };

        map.sql_resources
            .insert("multi_mv".to_string(), multi_setup);

        // Normalize should NOT convert this because the library only generates 1 setup statement
        let normalized = map.normalize();

        assert_eq!(
            normalized.sql_resources.len(),
            1,
            "SqlResource with multiple setup statements should be preserved"
        );
        assert!(
            normalized.materialized_views.is_empty(),
            "Should not convert MV with multiple setup statements"
        );
    }

    #[test]
    fn test_normalize_mv_requires_to_clause() {
        let mut map = InfrastructureMap::default();

        // Add an SqlResource that's a MV but missing TO clause (malformed)
        let missing_to = SqlResource {
            name: "no_to_mv".to_string(),
            database: None,
            source_file: None,
            source_line: None,
            source_column: None,
            setup: vec![
                "CREATE MATERIALIZED VIEW IF NOT EXISTS no_to_mv AS SELECT * FROM source"
                    .to_string(),
            ],
            teardown: vec!["DROP VIEW IF EXISTS no_to_mv".to_string()],
            pulls_data_from: vec![],
            pushes_data_to: vec![],
        };

        map.sql_resources.insert("no_to_mv".to_string(), missing_to);

        // Normalize should NOT convert this because MV must have TO clause
        let normalized = map.normalize();

        assert_eq!(
            normalized.sql_resources.len(),
            1,
            "SqlResource MV without TO clause should be preserved"
        );
        assert!(
            normalized.materialized_views.is_empty(),
            "Should not convert MV without TO clause"
        );
    }
}

#[cfg(test)]
mod version_tests {
    use super::*;

    #[test]
    fn test_proto_roundtrip_with_version() {
        let map = InfrastructureMap {
            moose_version: Some("0.3.45".to_string()),
            ..Default::default()
        };

        let bytes = map.to_proto_bytes();
        let decoded = InfrastructureMap::from_proto(bytes).unwrap();

        assert_eq!(decoded.moose_version, Some("0.3.45".to_string()));
    }

    #[test]
    fn test_proto_roundtrip_without_version() {
        let map = InfrastructureMap {
            moose_version: None,
            ..Default::default()
        };

        let bytes = map.to_proto_bytes();
        let decoded = InfrastructureMap::from_proto(bytes).unwrap();

        assert_eq!(decoded.moose_version, None);
    }

    #[test]
    fn test_proto_roundtrip_select_row_policies() {
        use crate::framework::core::infrastructure::select_row_policy::{
            SelectRowPolicy, TableReference,
        };

        let mut map = InfrastructureMap::default();
        map.select_row_policies.insert(
            "tenant_isolation".to_string(),
            SelectRowPolicy {
                name: "tenant_isolation".to_string(),
                tables: vec![
                    TableReference {
                        name: "events_1_0_0".to_string(),
                        database: None,
                    },
                    TableReference {
                        name: "orders_1_0_0".to_string(),
                        database: None,
                    },
                ],
                column: "org_id".to_string(),
                claim: "org_id".to_string(),
            },
        );
        map.select_row_policies.insert(
            "region_filter".to_string(),
            SelectRowPolicy {
                name: "region_filter".to_string(),
                tables: vec![TableReference {
                    name: "events_1_0_0".to_string(),
                    database: None,
                }],
                column: "region".to_string(),
                claim: "region".to_string(),
            },
        );

        let bytes = map.to_proto_bytes();
        let decoded = InfrastructureMap::from_proto(bytes).unwrap();

        assert_eq!(decoded.select_row_policies.len(), 2);

        let tenant = decoded.select_row_policies.get("tenant_isolation").unwrap();
        assert_eq!(tenant.name, "tenant_isolation");
        assert_eq!(tenant.tables.len(), 2);
        assert_eq!(tenant.tables[0].name, "events_1_0_0");
        assert_eq!(tenant.tables[0].database, None);
        assert_eq!(tenant.tables[1].name, "orders_1_0_0");
        assert_eq!(tenant.column, "org_id");
        assert_eq!(tenant.claim, "org_id");

        let region = decoded.select_row_policies.get("region_filter").unwrap();
        assert_eq!(region.name, "region_filter");
        assert_eq!(region.tables.len(), 1);
        assert_eq!(region.tables[0].name, "events_1_0_0");
        assert_eq!(region.column, "region");
        assert_eq!(region.claim, "region");
    }

    #[test]
    fn test_backward_compatibility_json() {
        let old_json = r#"{
            "default_database": "test_db",
            "topics": {},
            "tables": {},
            "api_endpoints": {},
            "dmv1_views": {},
            "topic_to_table_sync_processes": {},
            "topic_to_topic_sync_processes": {},
            "function_processes": {},
            "consumption_api_web_server": {},
            "orchestration_workers": {},
            "sql_resources": {},
            "workflows": {},
            "web_apps": {},
            "materialized_views": {},
            "views": {}
        }"#;

        let map: InfrastructureMap = serde_json::from_str(old_json).unwrap();
        assert_eq!(map.moose_version, None);
    }

    #[test]
    fn test_version_serialization_skips_none() {
        let map = InfrastructureMap {
            moose_version: None,
            ..Default::default()
        };

        let json = serde_json::to_string(&map).unwrap();
        assert!(!json.contains("moose_version"), "None should be skipped");
    }

    #[test]
    fn test_version_serialization_includes_some() {
        let map = InfrastructureMap {
            moose_version: Some("1.2.3".to_string()),
            ..Default::default()
        };

        let json = serde_json::to_string(&map).unwrap();
        assert!(json.contains("\"moose_version\":\"1.2.3\""));
    }
}

#[cfg(test)]
mod mirrorable_external_tables_tests {
    use super::*;
    use crate::framework::core::infrastructure::table::{Column, ColumnType, IntType};
    use crate::framework::versions::Version;
    use crate::infrastructure::olap::clickhouse::config::DEFAULT_DATABASE_NAME;

    #[test]
    fn test_get_mirrorable_external_tables() {
        let mut map = InfrastructureMap::default();

        // 1. ExternallyManaged table with MergeTree engine (supports SELECT) - SHOULD be returned
        let external_mergetree = Table {
            name: "external_mergetree".to_string(),
            engine: ClickhouseEngine::MergeTree,
            columns: vec![Column {
                name: "id".to_string(),
                data_type: ColumnType::Int(IntType::Int64),
                required: true,
                unique: false,
                primary_key: true,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            }],
            order_by: OrderBy::Fields(vec!["id".to_string()]),
            partition_by: None,
            sample_by: None,
            version: Some(Version::from_string("1.0".to_string())),
            source_primitive: PrimitiveSignature {
                name: "test".to_string(),
                primitive_type: PrimitiveTypes::DataModel,
            },
            metadata: None,
            life_cycle: LifeCycle::ExternallyManaged,
            engine_params_hash: None,
            table_settings_hash: None,
            table_settings: None,
            indexes: vec![],
            projections: vec![],
            database: None,
            table_ttl_setting: None,
            cluster_name: None,
            primary_key_expression: None,
            seed_filter: Default::default(),
        };

        // 2. ExternallyManaged table with Kafka engine (write-only) - should NOT be returned
        let external_kafka = Table {
            name: "external_kafka".to_string(),
            engine: ClickhouseEngine::Kafka {
                broker_list: "localhost:9092".to_string(),
                topic_list: "test_topic".to_string(),
                group_name: "test_group".to_string(),
                format: "JSONEachRow".to_string(),
            },
            columns: vec![Column {
                name: "id".to_string(),
                data_type: ColumnType::Int(IntType::Int64),
                required: true,
                unique: false,
                primary_key: false,
                default: None,
                annotations: vec![],
                comment: None,
                ttl: None,
                codec: None,
                materialized: None,
                alias: None,
            }],
            order_by: OrderBy::Fields(vec![]),
            partition_by: None,
            sample_by: None,
            version: Some(Version::from_string("1.0".to_string())),
            source_primitive: PrimitiveSignature {
                name: "test".to_string(),
                primitive_type: PrimitiveTypes::DataModel,
            },
            metadata: None,
            life_cycle: LifeCycle::ExternallyManaged,
            engine_params_hash: None,
            table_settings_hash: None,
            table_settings: None,
            indexes: vec![],
            projections: vec![],
            database: None,
            table_ttl_setting: None,
            cluster_name: None,
            primary_key_expression: None,
            seed_filter: Default::default(),
        };

        // 3. FullyManaged table with MergeTree (supports SELECT but wrong lifecycle) - should NOT be returned
        let mut managed_mergetree = external_mergetree.clone();
        managed_mergetree.name = "managed_mergetree".to_string();
        managed_mergetree.life_cycle = LifeCycle::FullyManaged;

        // Insert tables into the map
        map.tables.insert(
            external_mergetree.id(DEFAULT_DATABASE_NAME),
            external_mergetree.clone(),
        );
        map.tables.insert(
            external_kafka.id(DEFAULT_DATABASE_NAME),
            external_kafka.clone(),
        );
        map.tables.insert(
            managed_mergetree.id(DEFAULT_DATABASE_NAME),
            managed_mergetree.clone(),
        );

        // Call the method under test
        let mirrorable = map.get_mirrorable_external_tables();

        // Assert: should only return the ExternallyManaged MergeTree table
        assert_eq!(
            mirrorable.len(),
            1,
            "Should return exactly 1 mirrorable table"
        );
        assert_eq!(
            mirrorable[0].name, "external_mergetree",
            "Should return the ExternallyManaged MergeTree table"
        );

        // Verify the Kafka table (write-only engine) is NOT included
        assert!(
            !mirrorable.iter().any(|t| t.name == "external_kafka"),
            "Kafka table should not be mirrorable (write-only engine)"
        );

        // Verify the FullyManaged table is NOT included
        assert!(
            !mirrorable.iter().any(|t| t.name == "managed_mergetree"),
            "FullyManaged table should not be mirrorable (wrong lifecycle)"
        );
    }
}

#[cfg(test)]
mod diff_select_row_policy_tests {
    use super::*;
    use std::collections::HashMap;

    fn create_test_row_policy(
        name: &str,
        tables: Vec<&str>,
        column: &str,
        claim: &str,
    ) -> crate::framework::core::infrastructure::select_row_policy::SelectRowPolicy {
        use crate::framework::core::infrastructure::table::TableReference;
        crate::framework::core::infrastructure::select_row_policy::SelectRowPolicy {
            name: name.to_string(),
            tables: tables
                .into_iter()
                .map(|t| TableReference {
                    name: t.to_string(),
                    database: None,
                })
                .collect(),
            column: column.to_string(),
            claim: claim.to_string(),
        }
    }

    #[test]
    fn test_diff_select_row_policy_no_changes() {
        let policy = create_test_row_policy("tenant_iso", vec!["events"], "org_id", "org_id");
        let mut policies = HashMap::new();
        policies.insert("tenant_iso".to_string(), policy);

        let mut changes = vec![];
        InfrastructureMap::diff_select_row_policies(&policies, &policies, &mut changes);
        assert!(
            changes.is_empty(),
            "Expected no changes for identical policies"
        );
    }

    #[test]
    fn test_diff_select_row_policy_add() {
        let policy = create_test_row_policy("tenant_iso", vec!["events"], "org_id", "org_id");
        let mut target = HashMap::new();
        target.insert("tenant_iso".to_string(), policy.clone());

        let mut changes = vec![];
        InfrastructureMap::diff_select_row_policies(&HashMap::new(), &target, &mut changes);
        assert_eq!(changes.len(), 1);
        match &changes[0] {
            OlapChange::SelectRowPolicy(Change::Added(p)) => {
                assert_eq!(**p, policy);
            }
            _ => panic!("Expected SelectRowPolicy Added"),
        }
    }

    #[test]
    fn test_diff_select_row_policy_remove() {
        let policy = create_test_row_policy("tenant_iso", vec!["events"], "org_id", "org_id");
        let mut current = HashMap::new();
        current.insert("tenant_iso".to_string(), policy.clone());

        let mut changes = vec![];
        InfrastructureMap::diff_select_row_policies(&current, &HashMap::new(), &mut changes);
        assert_eq!(changes.len(), 1);
        match &changes[0] {
            OlapChange::SelectRowPolicy(Change::Removed(p)) => {
                assert_eq!(**p, policy);
            }
            _ => panic!("Expected SelectRowPolicy Removed"),
        }
    }

    #[test]
    fn test_diff_select_row_policy_update() {
        let before = create_test_row_policy("tenant_iso", vec!["events"], "org_id", "org_id");
        let after =
            create_test_row_policy("tenant_iso", vec!["events", "logs"], "org_id", "org_id");
        let mut current = HashMap::new();
        current.insert("tenant_iso".to_string(), before.clone());
        let mut target = HashMap::new();
        target.insert("tenant_iso".to_string(), after.clone());

        let mut changes = vec![];
        InfrastructureMap::diff_select_row_policies(&current, &target, &mut changes);
        assert_eq!(changes.len(), 1);
        match &changes[0] {
            OlapChange::SelectRowPolicy(Change::Updated {
                before: b,
                after: a,
            }) => {
                assert_eq!(**b, before);
                assert_eq!(**a, after);
            }
            _ => panic!("Expected SelectRowPolicy Updated"),
        }
    }

    mod mv_population {
        use super::*;
        use crate::framework::core::infrastructure::materialized_view::MaterializedView;
        use crate::framework::core::infrastructure::refresh::{
            IntervalUnit, RefreshInterval, RefreshKind, RefreshSchedule,
        };
        use std::collections::HashMap;

        fn mv(name: &str, refresh: Option<RefreshSchedule>) -> MaterializedView {
            MaterializedView {
                name: name.to_string(),
                database: None,
                select_sql: "SELECT 1".to_string(),
                source_tables: vec![],
                target_table: "t".to_string(),
                target_database: None,
                metadata: None,
                life_cycle: LifeCycle::FullyManaged,
                refresh,
            }
        }

        fn refresh(days: u64) -> RefreshSchedule {
            RefreshSchedule {
                kind: RefreshKind::Every,
                interval: RefreshInterval {
                    value: days,
                    unit: IntervalUnit::Day,
                },
                offset: None,
                randomize_for: None,
                append: false,
                unmodelled: None,
            }
        }

        fn diff(
            before: HashMap<String, MaterializedView>,
            after: HashMap<String, MaterializedView>,
        ) -> Vec<OlapChange> {
            let mut changes = vec![];
            let mut filtered = vec![];
            InfrastructureMap::diff_materialized_views(
                &before,
                &after,
                &HashMap::new(),
                false,
                DEFAULT_DATABASE_NAME,
                &mut changes,
                &mut filtered,
                true,
            );
            changes
        }

        fn populations(changes: &[OlapChange]) -> usize {
            changes
                .iter()
                .filter(|c| matches!(c, OlapChange::PopulateMaterializedView { .. }))
                .count()
        }

        #[test]
        fn refreshable_mv_is_not_populated() {
            let new_mv = mv("fresh", Some(refresh(1)));
            let changes = diff(
                HashMap::new(),
                HashMap::from([("fresh".to_string(), new_mv)]),
            );
            assert_eq!(changes.len(), 1);
            assert_eq!(populations(&changes), 0);

            // A schedule-only update must not repopulate either.
            let changes = diff(
                HashMap::from([("fresh".to_string(), mv("fresh", Some(refresh(1))))]),
                HashMap::from([("fresh".to_string(), mv("fresh", Some(refresh(2))))]),
            );
            assert_eq!(changes.len(), 1);
            assert_eq!(populations(&changes), 0);
        }

        /// Diffs one view from `before` to `after` under `life_cycle` with
        /// lifecycle respected; returns (applied, filtered).
        fn diff_protected(
            before: MaterializedView,
            after: MaterializedView,
            life_cycle: LifeCycle,
        ) -> (Vec<OlapChange>, Vec<FilteredChange>) {
            let before = MaterializedView {
                life_cycle,
                ..before
            };
            let after = MaterializedView {
                life_cycle,
                ..after
            };
            let mut changes = vec![];
            let mut filtered = vec![];
            InfrastructureMap::diff_materialized_views(
                &HashMap::from([(before.name.clone(), before)]),
                &HashMap::from([(after.name.clone(), after)]),
                &HashMap::new(),
                false,
                DEFAULT_DATABASE_NAME,
                &mut changes,
                &mut filtered,
                true,
            );
            (changes, filtered)
        }

        #[test]
        fn deletion_protected_allows_schedule_only_change() {
            let (changes, filtered) = diff_protected(
                mv("v", Some(refresh(1))),
                mv("v", Some(refresh(2))),
                LifeCycle::DeletionProtected,
            );
            assert!(filtered.is_empty(), "filtered: {filtered:?}");
            assert!(matches!(
                changes.as_slice(),
                [OlapChange::MaterializedView(Change::Updated { .. })]
            ));
        }

        #[test]
        fn deletion_protected_still_blocks_drop_create_change() {
            let mut changed_select = mv("v", Some(refresh(1)));
            changed_select.select_sql = "SELECT 2".to_string();
            let mut appended = refresh(2);
            appended.append = true;
            for after in [changed_select, mv("v", Some(appended))] {
                let (changes, filtered) = diff_protected(
                    mv("v", Some(refresh(1))),
                    after,
                    LifeCycle::DeletionProtected,
                );
                assert!(changes.is_empty(), "applied: {changes:?}");
                assert_eq!(filtered.len(), 1);
            }
        }

        #[test]
        fn externally_managed_blocks_schedule_only_change() {
            let (changes, filtered) = diff_protected(
                mv("v", Some(refresh(1))),
                mv("v", Some(refresh(2))),
                LifeCycle::ExternallyManaged,
            );
            assert!(changes.is_empty(), "applied: {changes:?}");
            assert_eq!(filtered.len(), 1);
        }

        #[test]
        fn incremental_mv_is_still_populated() {
            let changes = diff(
                HashMap::new(),
                HashMap::from([("plain".to_string(), mv("plain", None))]),
            );
            assert_eq!(changes.len(), 2);
            assert_eq!(populations(&changes), 1);
        }
    }
}
