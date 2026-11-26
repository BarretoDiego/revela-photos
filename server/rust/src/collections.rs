use std::{collections::HashMap, net::SocketAddr, sync::Arc};

use axum::{
    extract::{ConnectInfo, State},
    http::HeaderMap,
    response::Response,
};
use serde_json::json;

use crate::{
    App,
    albums::{db_action, json_response},
    ingest::actor,
};

const VISIBLE: &str = "a.trashed_at IS NULL AND (?1='owner' OR a.owner_id=?2 OR EXISTS (
    SELECT 1 FROM album_assets aa JOIN album_members am ON aa.album_id=am.album_id
    WHERE aa.asset_id=a.id AND am.user_id=?2))";

pub async fn timeline(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    json_response(
        async {
            let actor = actor(&app, peer, &headers).await?;
            db_action(&app, move |db| {
                let mut statement = db.prepare_cached(&format!(
                    "SELECT substr(a.taken_at,1,7) AS month,COUNT(*) FROM assets a
                 WHERE {VISIBLE} GROUP BY month ORDER BY month DESC"
                ))?;
                let buckets = statement
                    .query_map((actor.role, actor.owner), |row| {
                        let month: String = row.get(0)?;
                        let year = month.chars().take(4).collect::<String>();
                        Ok(json!({"month":month,"year":year,"count":row.get::<_,i64>(1)?}))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(json!({"buckets":buckets}))
            })
            .await
        }
        .await,
    )
}

struct Place {
    key: String,
    name: String,
    lat: f64,
    lon: f64,
    assets: Vec<String>,
}

fn fixed(num: f64, digits: usize) -> String {
    let num = if num == 0.0 { 0.0 } else { num };
    let scale = 10_u32.pow(digits as u32) as f64;
    // Number.toFixed rounds exact halfway values away from zero.
    let half = num * scale;
    if half.fract().abs() == 0.5
        && num.abs().fract() * 2_u32.pow(digits as u32 + 1) as f64 % 1.0 == 0.0
    {
        return format!("{:.*}", digits, half.round() / scale);
    }
    format!("{num:.digits$}")
}

pub async fn places(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    json_response(
        async {
            let actor = actor(&app, peer, &headers).await?;
            db_action(&app, move |db| {
                let mut statement = db.prepare_cached(&format!(
                    "SELECT a.id,a.gps_lat,a.gps_lon,a.place_name FROM assets a
                 WHERE {VISIBLE} AND a.gps_lat IS NOT NULL AND a.gps_lon IS NOT NULL
                 ORDER BY a.taken_at DESC LIMIT 500"
                ))?;
                let mut groups = Vec::<Place>::new();
                let mut positions = HashMap::<String, usize>::new();
                let mut rows = statement.query((actor.role, actor.owner))?;
                while let Some(row) = rows.next()? {
                    let id: String = row.get(0)?;
                    let lat: f64 = row.get(1)?;
                    let lon: f64 = row.get(2)?;
                    let name: Option<String> = row.get(3)?;
                    let name = name
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty());
                    let key = name.map_or_else(
                        || format!("{},{}", fixed(lat, 1), fixed(lon, 1)),
                        str::to_owned,
                    );
                    if let Some(position) = positions.get(&key) {
                        groups[*position].assets.push(id);
                    } else {
                        let name = name.map_or_else(
                            || format!("{}, {}", fixed(lat, 3), fixed(lon, 3)),
                            str::to_owned,
                        );
                        positions.insert(key.clone(), groups.len());
                        groups.push(Place {
                            key,
                            name,
                            lat,
                            lon,
                            assets: vec![id],
                        });
                    }
                }
                groups.sort_by_key(|group| std::cmp::Reverse(group.assets.len()));
                let places = groups.into_iter().map(|group| json!({
                "key":group.key,"name":group.name,"lat":group.lat,"lon":group.lon,
                "count":group.assets.len(),"coverAssetId":group.assets[0],"assetIds":group.assets,
            })).collect::<Vec<_>>();
                Ok(json!({"places":places}))
            })
            .await
        }
        .await,
    )
}
