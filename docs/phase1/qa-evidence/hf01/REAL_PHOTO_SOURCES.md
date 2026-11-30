# Real-photograph evidence sources (WO-HF-01 Step 1)

The 12-image quality set under this directory is synthetic (ImageGen, photo-realistic).
The `real-hair-01` / `real-fur-01` cases use the following real photographs.
Both are **CC0 1.0** (public-domain dedication), so the originals are stored
verbatim alongside the captures under `real/`.

| Case | File (this dir) | Original | Size | SHA-256 (original JPG) | Author | License |
|------|-----------------|----------|------|------------------------|--------|---------|
| real-hair-01 (`person-hair`) | `real/real-hair-01-source.jpg` | [Model Features (Unsplash)](https://commons.wikimedia.org/wiki/File:Model_Features_(Unsplash).jpg) — 5400×3800 (20.52 MP) | 6,430,012 B | `46c998aef75a5920235467bfad4bb7ea14b9c9641de8bedfaa64832c6dc31535` | Clem Onojeghuo (`clemono2`) via Unsplash | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |
| real-fur-01 (`fur-animal`) | `real/real-fur-01-source.jpg` | [White cat (27248622835)](https://commons.wikimedia.org/wiki/File:White_cat_(27248622835).jpg) — 5184×3456 (17.92 MP) | 3,484,391 B | `70f61db8863ce2887f040858719ee97d56573ae62f7cbaee0c59b92e5638ed06` | jasminerebecca42 via Flickr | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) |

Notes:

- The originals were downloaded from Wikimedia Commons at full resolution and
  uploaded to the app through its normal file-input path; nothing was resized,
  retouched, or re-encoded before loading. The app's preview/working resolution
  (long edge ≤2048 px) and the source-resolution cutout exports are captured as-is.
- The CC0 dedication carries no attribution requirement; authors are credited above
  as a courtesy.
- Nothing here is fetched by the app at runtime; these files exist only as QA
  evidence and reproduction inputs.