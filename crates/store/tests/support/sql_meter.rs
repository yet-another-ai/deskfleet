//! Statement, bind, result-row and payload ceilings for isolated store fixtures.
use sea_orm::{ConnectionTrait, QueryResult, Statement, metric::Info};
use std::sync::{Arc, Mutex};

#[derive(Default)]
pub struct SqlMeter(Arc<Mutex<Option<Vec<Statement>>>>);

impl SqlMeter {
    pub fn start(&self) -> impl Fn(&Info<'_>) + Send + Sync + 'static {
        let log = Arc::clone(&self.0);
        *log.lock().unwrap() = Some(Vec::new());
        move |metric| {
            if let Some(statements) = log.lock().unwrap().as_mut() {
                assert!(!metric.failed, "query failed while metering");
                statements.push(metric.statement.clone());
            }
        }
    }

    pub fn finish(&self, max_queries: usize) -> Vec<Statement> {
        let statements = self.0.lock().unwrap().take().unwrap();
        let binds: usize = statements
            .iter()
            .filter_map(|s| s.values.as_ref())
            .flat_map(|values| &values.0)
            .map(|value| value.to_string().len())
            .sum();
        let count = statements.len();
        assert!((1..=max_queries).contains(&count), "{count} SQL queries");
        assert!(binds < 16 * 1024, "{binds} bytes of SQL literal values");
        statements
    }

    /// SeaORM metrics include the bound statement but no result rows. Replay
    /// only SELECTs against the unchanged, single-writer fixture to measure
    /// the rows crossing the database boundary, including discarded columns.
    pub async fn reads(
        &self,
        db: &impl ConnectionTrait,
        max_queries: usize,
        max_rows: usize,
        column_bytes: impl Fn(&QueryResult, usize) -> usize,
    ) -> (usize, usize) {
        let statements = self.finish(max_queries);
        let count = statements.len();
        let mut rows = 0;
        let mut bytes = 0;
        for statement in statements {
            assert!(statement.sql.starts_with("SELECT "));
            for row in db.query_all_raw(statement).await.unwrap() {
                rows += 1;
                for index in 0..row.column_names().len() {
                    bytes += column_bytes(&row, index);
                }
            }
        }
        assert!((1..=max_rows).contains(&rows), "{rows} SQL result rows");
        assert!(bytes < 16 * 1024, "{bytes} bytes in SQL result columns");
        (count, rows)
    }
}
