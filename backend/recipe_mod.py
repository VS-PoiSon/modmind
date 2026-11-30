"""Package one vanilla crafting recipe as a loader-native resource mod."""
import base64
import io
import json
import re
import zipfile


def supported(project):
    return (project.get("minecraft"), project.get("loader")) in {
        ("1.20.1", "forge"), ("1.20.1", "neoforge"), ("1.21.1", "neoforge"),
    }


def build_recipe(project, spec):
    if not supported(project):
        raise ValueError("Unsupported recipe target")
    mod_id = project["modId"].replace("-", "_")
    if not re.fullmatch(r"[a-z][a-z0-9_]{1,63}", mod_id):
        raise ValueError("Invalid mod id")
    ingredients = {}
    for field in ("center", "ring", "result"):
        item = spec[field]
        if not isinstance(item, str) or not re.fullmatch(r"(minecraft:)?[a-z0-9_]+", item):
            raise ValueError("Invalid item id")
        ingredients[field] = "minecraft:" + item.split(":")[-1]

    modern = project["minecraft"] == "1.21.1"
    result = {"id" if modern else "item": ingredients["result"], "count": 1}
    if modern and spec.get("display_name"):
        name = spec["display_name"]
        if not isinstance(name, str) or len(name) > 80:
            raise ValueError("Invalid item name")
        result["components"] = {"minecraft:custom_name": json.dumps({"text": name, "italic": False}, ensure_ascii=False)}
    recipe = {"type": "minecraft:crafting_shaped", "category": "misc",
              "pattern": ["###", "#X#", "###"],
              "key": {"#": {"item": ingredients["ring"]}, "X": {"item": ingredients["center"]}},
              "result": result}
    metadata = ('modLoader="lowcodefml"\nloaderVersion="' + ("[1,)" if modern else "[47,)") +
                '"\nlicense="All Rights Reserved"\n[[mods]]\nmodId="' + mod_id +
                '"\nversion="1.0.0"\ndisplayName=' + json.dumps(project["name"], ensure_ascii=False) +
                '\ndescription=' + json.dumps(project.get("description", ""), ensure_ascii=False) + "\n")
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as jar:
        jar.writestr("META-INF/" + ("neoforge.mods.toml" if modern else "mods.toml"), metadata)
        jar.writestr("pack.mcmeta", json.dumps({"pack": {"pack_format": 48 if modern else 15,
                                                        "description": project["name"]}}))
        folder = "recipe" if modern else "recipes"
        jar.writestr(f"data/{mod_id}/{folder}/special_craft.json", json.dumps(recipe, ensure_ascii=False))
    return base64.b64encode(archive.getvalue()).decode("ascii")
