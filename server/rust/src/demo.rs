use tempfile::NamedTempFile;

use crate::{
    App,
    albums::db_action,
    ingest::{self, Failure},
    pipeline::iso_now,
};

struct Scene {
    filename: &'static str,
    taken: &'static str,
    place: &'static str,
    gps: (f64, f64),
    favorite: bool,
    backed_up: bool,
    jpeg: &'static [u8],
}

// JPEGs are the original synthetic scenes rendered by server/src/media/demo-seed.ts.
const SCENES: [Scene; 4] = [
    Scene {
        filename: "IMG_serra_amanhecer.jpg",
        taken: "2026-10-18T06:42:00.000Z",
        place: "Serra da Mantiqueira, Brasil",
        gps: (-22.739, -45.591),
        favorite: true,
        backed_up: true,
        jpeg: include_bytes!("../demo/IMG_serra_amanhecer.jpg"),
    },
    Scene {
        filename: "IMG_praia_mar.jpg",
        taken: "2026-10-12T16:15:00.000Z",
        place: "Florianópolis, Brasil",
        gps: (-27.595, -48.548),
        favorite: false,
        backed_up: true,
        jpeg: include_bytes!("../demo/IMG_praia_mar.jpg"),
    },
    Scene {
        filename: "IMG_cafe_atelier.jpg",
        taken: "2026-09-25T11:20:00.000Z",
        place: "São Paulo, Brasil",
        gps: (-23.55, -46.633),
        favorite: true,
        backed_up: false,
        jpeg: include_bytes!("../demo/IMG_cafe_atelier.jpg"),
    },
    Scene {
        filename: "IMG_lisboa_bonde.jpg",
        taken: "2026-06-14T18:05:00.000Z",
        place: "Lisboa, Portugal",
        gps: (38.722, -9.139),
        favorite: false,
        backed_up: true,
        jpeg: include_bytes!("../demo/IMG_lisboa_bonde.jpg"),
    },
];

pub async fn seed(app: &App) -> Result<(), Failure> {
    let owner = db_action(app, |db| {
        if db.query_row("SELECT EXISTS (SELECT 1 FROM assets)", [], |row| {
            row.get::<_, bool>(0)
        })? {
            return Ok(None);
        }
        let owner: String = db.query_row(
            "SELECT id FROM users WHERE role='owner' ORDER BY created_at ASC LIMIT 1",
            [],
            |row| row.get(0),
        )?;
        Ok(Some(owner))
    })
    .await?;
    let Some(owner) = owner else {
        return Ok(());
    };
    let mut demos = Vec::with_capacity(SCENES.len());
    for scene in &SCENES {
        let source = NamedTempFile::new_in(&app.root)?;
        tokio::fs::write(source.path(), scene.jpeg).await?;
        let asset = ingest::demo_scene(
            app,
            &owner,
            source.path(),
            scene.filename,
            scene.taken,
            scene.place,
            scene.jpeg,
        )
        .await?;
        demos.push((asset, scene));
    }
    db_action(app, move |db| {
        let tx = db.transaction()?;
        let album = uuid::Uuid::new_v4().to_string();
        let now = iso_now();
        tx.execute("INSERT INTO albums (id,owner_id,title,description,cover_asset_id,created_at,updated_at)
            VALUES (?1,?2,'Viagens & Luz Natural','Álbum de demonstração da Fototeca',?3,?4,?4)",
            (&album, &owner, &demos[0].0, &now))?;
        for (id, scene) in demos {
            tx.execute("UPDATE assets SET gps_lat=?1,gps_lon=?2,favorite=?3 WHERE id=?4",
                (scene.gps.0, scene.gps.1, scene.favorite, &id))?;
            if scene.backed_up {
                tx.execute("UPDATE assets SET sync_state='backed_up_gphotos',gphotos_media_id=?1,gphotos_backed_up_at=?2
                    WHERE id=?3", (format!("demo:{}", &id[..8]), &now, &id))?;
            }
            tx.execute("INSERT OR IGNORE INTO album_assets (album_id,asset_id,added_at,added_by) VALUES (?1,?2,?3,?4)",
                (&album,&id,&now,&owner))?;
        }
        tx.commit()?;
        Ok(())
    }).await
}
