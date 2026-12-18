"""Browser-side application state, UI bindings and Three.js bridge."""
import asyncio
from collections import Counter
from hashlib import sha256
from html import escape
import json
from math import floor, hypot, prod
from random import Random
from time import monotonic
import re

from pyodide.ffi import create_proxy
from pyodide.http import pyfetch
from pyscript import document, window

startup_error = None
try:
    from groups import (
        MARKERS, OVERFLOW, SPAWNER, SUBSTITUTE, align_substitute, batch_members, bounds, ensure_overflows,
        mirrored, normalized, placements, quarter_turn, resolve_template, solid_counts,
        substitute_key, template_intersects, template_overlaps, translated, validate_substitute_clusters,
    )
    from packer import (
        NORMALS, ZONES, constrain_axis, default_normal, gravity, intersects,
        occluded_ids, overlapping_ids, pick_box, ray_hit, rotate,
        snap_position, supports, upper,
    )
    from group_search import group_steps
except Exception as error:
    startup_error = error


GROUP_KEY = "3d-pallet-studio.groups.v1"
PROJECT_GROUPS_HIDDEN_KEY = "3d-pallet-studio.project-groups.hidden.v1"
STOCK_KEY = "3d-pallet-studio.spawner-counts.v1"
LOAD_HEIGHT_KEY = "stpal.load-height.v1"
DEFAULT_LOAD_HEIGHT = 200
SAFE_INTEGER = 2 ** 53 - 1
DEFAULT_RULE = {"default_normal": "FRONT", "default_zone": "any", "code": ""}
DEFAULT_SPEC = {
    "pallet_dims": (80, 120, 14),
    "boxes": {
        "A": {"code": "X041", "dims": (34, 27, 14), "default_normal": "FRONT", "default_zone": "front_left"},
        "B": {"code": "X041", "dims": (44, 31, 14), "default_normal": "RIGHT", "default_zone": "front_right"},
        "C": {"code": "X051", "dims": (40, 32, 29), "default_normal": "OUTER_X", "default_zone": "back"},
        "D": {"code": "X011", "dims": (64, 40, 14), "default_normal": "BACK", "default_zone": "back"},
        "E": {"code": "X051", "dims": (49, 32, 30), "default_normal": "BACK", "default_zone": "back"},
    },
}
QUOTA_COUNTS = {"A": 12, "B": 8, "C": 4, "D": 2, "E": 1}
SNAP_OPTIONS = ("grid", "boundary", "face", "alignment", "column")
HEIGHT_BANDS = ((170, "bus", "BUS"), (200, "plandeka", "PLANDEKA"),
                (280, "solo", "SOLO"), (340, "tir", "TIR"))
SHORTCUT_CODES = {f"Key{letter.upper()}": letter for letter in "adgrxyz"}
DESCRIPTIONS = {
    "visualize": "Inspect imported geometry and label visibility.",
    "sandbox": "Build and edit your pallet freely.",
    "quota": "Build with a fixed stock of each box type.",
    "groups": "Choose candidate groups and set target counts. The generator can use any combination of them.",
    "batch": "Generate multiple pallets from the checked groups and save them in a folder.",
    "scan": "Simulate scanning the current pallet or generate scan logs for JSON files.",
    "reconstruct": "Load a scan log to reconstruct an editable pallet using a trained ONNX model.",
}


def el(name):
    return document.getElementById(name)


def all_elements(selector):
    listing = document.querySelectorAll(selector)
    return [listing.item(i) for i in range(listing.length)]


def text(name, value):
    el(name).textContent = str(value)


def height_band(centimetres):
    return next(((key, label) for limit, key, label in HEIGHT_BANDS if centimetres <= limit),
                ("over", "TOO HIGH!"))

def integer(value, label, low=0, high=SAFE_INTEGER):
    if type(value) is not int or not low <= value <= high:
        raise ValueError(f"{label} must be a whole number between {low:,} and {high:,}.")
    return value


def input_integer(name, low=0, high=SAFE_INTEGER):
    field = el(name)
    try:
        value = int(str(field.value))
    except ValueError:
        raise ValueError(f"Enter a whole number for {field.getAttribute('aria-label') or name}.") from None
    return integer(value, str(field.getAttribute("aria-label") or name), low, high)


def triple(value, label, low=1):
    if not isinstance(value, (list, tuple)) or len(value) != 3:
        raise ValueError(f"{label} must be an array of three integers.")
    return tuple(integer(part, label, low) for part in value)


def read_spec(data):
    if not isinstance(data, dict):
        raise ValueError("A specification must be a JSON object with pallet_dims and boxes.")
    if isinstance(data.get("boxes"), list):
        raise ValueError("The boxes field is an array. Open pallet documents with Import. A specification needs box definitions keyed by type.")
    if not isinstance(data.get("boxes"), dict):
        raise ValueError("The specification needs a boxes object keyed by type.")
    result = {"pallet_dims": triple(data.get("pallet_dims"), "Pallet dimensions"), "boxes": {}}
    for name, rule in data["boxes"].items():
        if not name.strip() or name == "CUSTOM" or not isinstance(rule, dict):
            raise ValueError("Use a nonempty name and a definition for each standard type. CUSTOM is reserved.")
        normal = rule.get("default_normal", "FRONT")
        zone = rule.get("default_zone", "any")
        if normal not in (*NORMALS, "OUTER_X"):
            raise ValueError(f"Type {name} has an invalid default_normal.")
        if zone not in ZONES:
            raise ValueError(f"Type {name} has an invalid default_zone. Choose {', '.join(ZONES)}.")
        code = rule.get("code", "")
        if not isinstance(code, str):
            raise ValueError(f"Type {name} needs a string warehouse code.")
        result["boxes"][name] = {
            "code": code, "dims": triple(rule.get("dims"), f"Dims of {name}"),
            "default_normal": normal, "default_zone": zone,
        }
    return result


def read_document(data, rules):
    if not isinstance(data, dict) or not isinstance(data.get("boxes"), list):
        raise ValueError("A pallet JSON needs pallet_dims and a boxes array.")
    pallet = triple(data.get("pallet_dims"), "Pallet dimensions")
    boxes, seen = [], set()
    for i, box in enumerate(data["boxes"], 1):
        if not isinstance(box, dict):
            raise ValueError(f"Box entry {i} must be an object.")
        identifier = integer(box.get("id"), f"ID of entry {i}", -SAFE_INTEGER)
        if identifier in seen:
            raise ValueError(f"Box ID {identifier} is duplicated.")
        seen.add(identifier)
        name = box.get("type")
        if not isinstance(name, str) or not name.strip():
            raise ValueError(f"Box #{identifier} needs a type.")
        dims = triple(box.get("dims"), f"Dims of #{identifier}")
        position = triple(box.get("corner_pos"), f"Position of #{identifier}", -SAFE_INTEGER)
        if position[2] < 0:
            raise ValueError(f"Box #{identifier} must sit at or above the pallet deck.")
        if any(abs(p + d) > SAFE_INTEGER for p, d in zip(position, dims)):
            raise ValueError(f"Box #{identifier} extends beyond the browser's integer range.")
        explicit = "normal" in box
        normal = box.get("normal") if explicit else default_normal(rules.get(name, DEFAULT_RULE), position, dims, pallet[0])
        if normal not in tuple(NORMALS):
            raise ValueError(f"Box #{identifier} has an invalid label normal.")
        item = {"id": identifier, "type": name, "dims": dims, "corner_pos": position,
                "normal": normal, "explicit_normal": explicit}
        article = box.get("item_code", box.get("barcode"))
        if isinstance(article, str) or type(article) is int and 0 <= article <= SAFE_INTEGER:
            item["item_code"] = article
        kind = box.get("kind")
        if kind == SPAWNER:
            limit = box.get("batch_limit", box.get("limit"))
            item.update(kind=kind, multiple=integer(box.get("multiple", 1), "Spawner multiple", 1),
                        limit=integer(limit, "Spawner limit", 1) if limit is not None else None,
                        legacy_limit="batch_limit" not in box, priority=integer(box.get("priority", 0), "Priority"))
            if "batch" in box:
                item["batch"] = integer(box["batch"], "Spawner link", -SAFE_INTEGER)
        elif kind == OVERFLOW:
            direction = box.get("direction", "TOP")
            if direction not in NORMALS:
                raise ValueError(f"Overflow marker #{identifier} has an invalid direction.")
            item.update(kind=kind, direction=direction,
                        batch=integer(box.get("batch"), "Overflow link", -SAFE_INTEGER))
        elif kind == SUBSTITUTE:
            limit = box.get("limit")
            item.update(kind=kind, batch=integer(box.get("batch"), "Substitute link", -SAFE_INTEGER),
                        chance=integer(box.get("chance", 50), "Substitute chance", 0, 100),
                        multiple=integer(box.get("multiple", 1), "Substitute multiple", 1),
                        limit=integer(limit, "Substitute limit", 1) if limit is not None else None,
                        priority=integer(box.get("priority", 0), "Priority"),
                        min_layers=integer(box.get("min_layers", 1), "Substitute layers", 1))
            if "auto_position" in box:
                if type(box["auto_position"]) is not bool:
                    raise ValueError(f"Substitute #{identifier} needs a boolean auto_position.")
                item["auto_position"] = box["auto_position"]
            if "cluster" in box:
                item["cluster"] = integer(box["cluster"], "Substitute cluster", -SAFE_INTEGER)
        elif kind not in (None, "remainder"):
            raise ValueError(f"Box #{identifier} has an invalid kind.")
        boxes.append(item)
    boxes = ensure_overflows(boxes, pallet, migrate=True)
    validate_substitute_clusters(boxes)
    return {"pallet_dims": pallet, "boxes": boxes}


def pack_document(pallet, boxes, rules, preserve_all_normals=False):
    items = []
    for box in boxes:
        item = {key: box[key] for key in ("id", "type", "dims", "corner_pos")}
        if "item_code" in box:
            item["item_code"] = box["item_code"]
        base = default_normal(rules.get(box["type"], DEFAULT_RULE), box["corner_pos"], box["dims"], pallet[0])
        if preserve_all_normals or box.get("explicit_normal") or box["normal"] != base:
            item["normal"] = box["normal"]
        if box.get("kind"):
            item["kind"] = box["kind"]
        if box.get("kind") == SPAWNER:
            item.update(multiple=box["multiple"], batch_limit=box["limit"], batch=box["batch"])
            if box.get("priority"):
                item["priority"] = box["priority"]
        if box.get("kind") == OVERFLOW:
            item.update(batch=box["batch"], direction=box["direction"])
        if box.get("kind") == SUBSTITUTE:
            item.update(batch=box["batch"], chance=box["chance"], multiple=box["multiple"],
                        limit=box["limit"], priority=box["priority"])
            item.update({field: box[field] for field in ("min_layers", "cluster", "auto_position") if field in box})
        items.append(item)
    return {"pallet_dims": pallet, "boxes": items}


def batch_filenames(pattern, count):
    if "{i}" not in pattern or not pattern.lower().endswith(".json"):
        raise ValueError("Use a .json filename pattern containing {i}, such as pallet_{i}.json.")
    if (re.search(r'[<>:"/\\|?*\x00-\x1f]', pattern) or "{" in pattern.replace("{i}", "")
            or "}" in pattern.replace("{i}", "") or pattern != pattern.strip()):
        raise ValueError("Enter a filename pattern without folder paths or special filename characters.")
    names = [pattern.replace("{i}", str(index)) for index in range(1, count + 1)]
    for name in names:
        stem = name.split(".", 1)[0].rstrip().upper()
        if (len(name.encode("utf-16-le")) > 500 or
                re.fullmatch(r"CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³]", stem)):
            raise ValueError(f"Invalid output filename: {name}")
    return names



def demo(spec):
    seed = [
        ("A", (0, 0, 0), None), ("B", (36, 0, 0), None),
        ("D", (0, 32, 0), None), ("E", (0, 72, 0), None),
        ("CUSTOM", (49, 75, 0), "FRONT"), ("C", (4, 35, 14), "RIGHT"),
        ("A", (4, 36, 43), None), ("B", (0, 73, 30), "FRONT"),
    ]
    expected = {name: rule["dims"] for name, rule in DEFAULT_SPEC["boxes"].items()}
    boxes = []
    if spec["pallet_dims"] == (80, 120, 14) and all(
        spec["boxes"].get(name, {}).get("dims") == dims for name, dims in expected.items()
    ):
        for index, (name, position, normal) in enumerate(seed, 1):
            box = {"id": index, "type": name, "corner_pos": position,
                   "dims": expected.get(name, (31, 43, 35))}
            if normal is not None:
                box["normal"] = normal
            boxes.append(box)
    return read_document({"pallet_dims": spec["pallet_dims"], "boxes": boxes}, spec["boxes"])["boxes"]


class Studio:
    def __init__(self, spec, scene, project_library=None):
        self.spec = spec
        self.scene = scene
        self.pallet = spec["pallet_dims"]
        self.boxes = demo(spec)
        self.name = "Demo pallet" if self.boxes else "Untitled pallet"
        self.selection = (self.boxes[0]["id"],) if self.boxes else ()
        self.mode = "sandbox"
        self.view = "perspective"
        self.orthographic = False
        self.force = self.xray = self.working = False
        self.batch_stopped = False
        self.batch_ranges = {}
        self.idle = not window.matchMedia("(prefers-reduced-motion: reduce)").matches
        self.undo = []
        self.redo = []
        self.quotas = {name: QUOTA_COUNTS.get(name, 0) for name in (*spec["boxes"], "CUSTOM")}
        self.group_targets = {}
        self.stock_counts = self.load_stock()
        self.load_height = self.read_load_height()
        el("max-height").value = str(self.load_height)
        self.recent_group_layouts = []
        self.proxies = []
        self.snap = {option: True for option in SNAP_OPTIONS}
        self.metrics_cache = None
        self.groups, self.group_warning = self.load_groups()
        self.project_group_keys = {}
        self.hidden_project_groups = set()
        if project_library is not None:
            try:
                project_groups = self.validate_groups(project_library)
                self.project_group_keys = {self.group_key(group): group for group in project_groups}
                hidden = window.localStorage.getItem(PROJECT_GROUPS_HIDDEN_KEY)
                self.hidden_project_groups = set(json.loads(str(hidden))) if hidden else set()
            except Exception:
                self.group_warning = "The project group library could not be fully loaded."
            excluded = {self.group_key(group) for group in self.groups} | self.hidden_project_groups
            self.groups.extend(group for key, group in self.project_group_keys.items() if key not in excluded)
        self.active_groups = set(range(len(self.groups)))
        self.scan_state = ""
        self.dialog_kind = None
        self.import_name = ""
        self.file_request = 0
        self.toast_timer = None
        self.pending = None
        self.drag = None
        self.paint_enabled = False
        self.paint = None
        self.mouse = None
        self.bind()
        self.render_palette()
        self.render_mode()
        self.render()
        self.scene.setIdle(self.idle)
        self.scene.ready()
        if self.group_warning:
            self.notice(self.group_warning, True)

    @property
    def rules(self):
        return self.spec["boxes"]

    @property
    def editable(self):
        return self.mode not in ("visualize", "scan") and not self.working

    @property
    def selected(self):
        return self.selection[-1] if self.selection else None

    def selected_boxes(self):
        by_id = {box["id"]: box for box in self.boxes}
        return [by_id[identifier] for identifier in self.selection]

    def substituted_batches(self):
        batches = {box["batch"] for box in self.boxes if box.get("kind") == SUBSTITUTE}
        if self.dialog_kind == "add-substitute" and el("dialog").open:
            batches.add(self.substitute_batch)
        return batches

    def transform_boxes(self):
        selected = self.selected_boxes()
        batches = {box["batch"] for box in selected if box.get("kind") == SPAWNER} & self.substituted_batches()
        extra = [box for box in self.boxes if box.get("kind") in MARKERS
                 and box.get("batch") in batches and box["id"] not in self.selection]
        return [*extra, *selected]

    def proxy(self, fn):
        reference = create_proxy(fn)
        self.proxies.append(reference)
        return reference

    def listen(self, target, event, fn):
        target.addEventListener(event, self.proxy(fn))

    def click(self, key, fn):
        self.listen(el(key), "click", lambda event: fn())

    def bind(self):
        buttons = {
            "new": self.new, "import": lambda: self.open_dialog("import"), "export": self.export_pallet,
            "snap": self.toggle_snap, "projection": self.toggle_projection,
            "solid": lambda: self.set_xray(False), "xray": lambda: self.set_xray(True),
            "undo": lambda: self.history(False), "redo": lambda: self.history(True),
            "mirror-x": lambda: self.mirror_pallet(0), "mirror-y": lambda: self.mirror_pallet(1),
            "gravity": self.drop, "force": self.toggle_force, "idle": self.toggle_idle,
            "help": lambda: self.open_dialog("help"), "spec": lambda: self.open_dialog("spec"),
            "duplicate": self.duplicate, "delete": self.delete,
            "face-paint": self.toggle_paint, "save-group": lambda: self.open_dialog("save-group"),
            "add-spawner": lambda: self.open_dialog("spawner"),
            "edit-spawner": lambda: self.open_dialog(
                "edit-substitute" if self.box().get("kind") == SUBSTITUTE else "edit-spawner"),
            "add-substitute": lambda: self.open_dialog("add-substitute"),
            "link-spawners": lambda: self.open_dialog(
                "link-substitutes" if self.substitute_selection() else "link-spawners"),
            "unlink-spawner": self.unlink_spawner,
            "resolve-spawners": lambda: self.open_dialog("resolve"),
            "groups-import": lambda: self.open_dialog("groups-import"),
            "groups-export": self.export_groups,
            "generate": lambda: asyncio.ensure_future(self.generate()),
            "batch-start": self.start_batch, "batch-stop": self.stop_batch,
            "dialog-close": lambda: el("dialog").close(),
            "dialog-cancel": lambda: el("dialog").close(),
        }
        for name, fn in buttons.items():
            self.click(name, fn)
        for view in ("perspective", "top", "front"):
            self.click(f"view-{view}", lambda view=view: self.set_view(view))
        for index, name in enumerate("xyz"):
            field = el(f"pos-{name}")
            self.listen(field, "change", lambda event, axis=index: self.numeric_move(axis))
            self.listen(field, "keydown", self.accept_input)
        for option in SNAP_OPTIONS:
            self.listen(el(f"snap-{option}"), "change", lambda event, opt=option: self.change_snap(opt, event))
        self.listen(el("mode"), "change", self.change_mode)
        self.listen(el("label-normal"), "change", self.change_normal)
        self.listen(el("overflow-direction"), "change", self.change_overflow)
        self.listen(el("batch-marker"), "change", self.choose_batch_marker)
        self.listen(el("palette"), "click", self.palette_click)
        self.listen(el("count-fields"), "change", self.count_change)
        self.listen(el("batch-count-fields"), "input", self.batch_range_input)
        self.listen(el("group-list"), "click", self.group_click)
        self.listen(el("group-list"), "change", self.group_change)
        self.listen(el("dialog-form"), "submit", self.submit_dialog)
        self.listen(el("dialog"), "close", self.dialog_closed)
        self.listen(el("dialog-content"), "change", self.read_dialog_file)
        self.listen(el("dialog-content"), "input", self.save_stock_input)
        self.listen(el("max-height"), "input", self.save_stock_input)
        self.listen(document, "pointerdown", self.close_popover)
        self.listen(window, "keydown", self.key)
        self.listen(window, "stpal-scan-pick", self.scan_pick)
        self.listen(window, "stpal-reconstruction", self.apply_reconstruction)
        self.listen(window, "pointermove", self.record_mouse)
        self.hide_toast = self.proxy(lambda: setattr(el("toast"), "hidden", True))
        events = window.Object.new()
        events.pick = self.proxy(self.pick)
        events.start = self.proxy(self.start_drag)
        events.move = self.proxy(self.move_drag)
        events.finish = self.proxy(self.finish_drag)
        events.rotate = self.proxy(lambda axis: self.rotate_box(axis, 1))
        events.faceStart = self.proxy(self.start_face)
        events.faceMove = self.proxy(self.move_face)
        events.faceFinish = self.proxy(self.finish_face)
        events.selectRect = self.proxy(self.select_rect)
        self.scene.bind(events)

    def notice(self, message, warning=False):
        toast = el("toast")
        toast.textContent = message
        toast.classList.toggle("warning", warning)
        toast.hidden = False
        if self.toast_timer is not None:
            window.clearTimeout(self.toast_timer)
        self.toast_timer = window.setTimeout(self.hide_toast, 5700 if warning else 3600)

    def snapshot(self):
        # Box and specification records are replaced, so history may share them.
        return self.pallet, self.boxes, self.spec, self.name, self.selection

    def commit(self, boxes=None, *, pallet=None, spec=None, name=None, selected=None, fit=False):
        before = self.snapshot()
        deck = self.pallet if pallet is None else pallet
        if boxes is not None:
            boxes = ensure_overflows(boxes, deck)
            validate_substitute_clusters(boxes)
            for box in boxes:
                self.validate_extents(box)
            self.boxes = boxes
        self.pallet = deck
        self.spec = self.spec if spec is None else spec
        self.name = self.name if name is None else name
        identifiers = {box["id"] for box in self.boxes}
        selection = () if selected is None else (selected,) if isinstance(selected, int) else selected
        self.selection = tuple(identifier for identifier in selection if identifier in identifiers)
        if before[:4] != self.snapshot()[:4]:
            self.undo.append(before)
            del self.undo[:-100]
            self.redo.clear()
        if spec is not None:
            self.render_palette()
            self.render_counts()
        self.render()
        if fit:
            self.scene.fit(self.view)

    def history(self, forward):
        if self.working:
            return
        stack, other = (self.redo, self.undo) if forward else (self.undo, self.redo)
        if stack:
            self.finish_drag(False)
            self.finish_face(False)
            other.append(self.snapshot())
            old_spec, old_pallet = self.spec, self.pallet
            self.pallet, self.boxes, self.spec, self.name, self.selection = stack.pop()
            if old_spec is not self.spec:
                self.render_palette()
                self.render_counts()
            self.render()
            if old_pallet != self.pallet:
                self.scene.fit(self.view)

    def render(self):
        if not self.metrics_cache or self.metrics_cache[:2] != (self.boxes, self.pallet):
            solids = [box for box in self.boxes if box.get("kind") != SUBSTITUTE]
            self.metrics_cache = (self.boxes, self.pallet, template_overlaps(self.boxes),
                                  occluded_ids(solids, self.pallet))
        _, _, overlapping, occluded = self.metrics_cache
        ghosts = self.substituted_batches()
        scanning = self.mode == "scan"
        display_boxes = [box for box in self.boxes if box.get("kind") not in MARKERS] if scanning else self.boxes
        self.scene.update(json.dumps({
            "pallet": self.pallet, "selected": self.selected, "selection": self.selection,
            "xray": self.xray, "editable": self.editable, "painting": self.paint_enabled and self.editable,
            "boxes": [dict(box, overlap=box["id"] in overlapping, occluded=box["id"] in occluded,
                           template_ghost=box.get("kind") in (SPAWNER, OVERFLOW)
                           and box.get("batch") in ghosts)
                      for box in display_boxes],
        }, separators=(",", ":"), ensure_ascii=False))
        self.publish_scan_document(display_boxes if scanning else None)
        text("document-name", self.name)
        text("pallet-size", " × ".join(f"{size * 10:,}" for size in self.pallet) + " mm")
        markers = sum(box.get("kind") in MARKERS for box in self.boxes)
        text("metric-count", f"{len(self.boxes) - markers} + {markers} markers" if markers else len(self.boxes))
        height = max((upper(box)[2] for box in self.boxes if box.get("kind") != SUBSTITUTE), default=0)
        band, label = height_band(height)
        text("metric-height", f"{height / 100:.2f} m")
        text("height-category", label)
        el("height-band").setAttribute("data-band", band)
        el("height-band").hidden = False
        text("metric-volume", f"{sum(prod(box['dims']) for box in self.boxes if box.get('kind') not in MARKERS) / 1e6:.3f} m³")
        text("metric-collisions", f"{len(overlapping)} overlapping" if overlapping else "Clear")
        el("collision-stat").classList.toggle("warn", bool(overlapping))
        el("xray-legend").hidden = not self.xray
        buttons = {"xray": self.xray, "solid": not self.xray, "force": self.force, "idle": self.idle,
                   "face-paint": self.paint_enabled and self.editable}
        buttons.update({f"view-{view}": self.view == view for view in ("perspective", "top", "front")})
        for name, enabled in buttons.items():
            el(name).classList.toggle("active", enabled)
            el(name).setAttribute("aria-pressed", str(enabled).lower())
        text("view-label", "Orthographic" if self.orthographic else "Perspective")
        el("projection").title = "Switch to " + ("perspective" if self.orthographic else "orthographic") + " projection"
        el("undo").disabled = self.working or not self.undo
        el("redo").disabled = self.working or not self.redo
        el("gravity").disabled = not self.editable or not self.boxes
        el("mirror-x").disabled = el("mirror-y").disabled = self.working or scanning or not self.boxes
        for field in all_elements("#batch-settings input, #batch-start"):
            field.disabled = self.working
        el("force").disabled = not self.editable
        el("face-paint").disabled = not self.editable
        el("add-spawner").disabled = not self.editable
        el("resolve-spawners").disabled = not self.editable or not markers
        el("groups-import").disabled = self.working
        el("groups-export").disabled = not self.groups
        for field in all_elements("#group-list [data-group-action]"):
            action = str(field.dataset.groupAction)
            field.disabled = (not self.editable) if action in ("add", "calculate") else self.working
        for name in ("new", "import", "mode", "spec", "generate", "max-height"):
            el(name).disabled = self.working
        self.refresh_counts()
        if scanning:
            el("inspector-body").hidden = el("inspector-empty").hidden = True
        else:
            self.render_inspector(overlapping, occluded)

    def publish_scan_document(self, boxes):
        payload = ""
        if boxes is not None:
            data = pack_document(self.pallet, boxes, self.rules)
            for original, exported in zip(boxes, data["boxes"]):
                if not original.get("explicit_normal"):
                    exported.pop("normal", None)
            filename = self.name if self.name.lower().endswith(".json") else self.name + ".json"
            payload = json.dumps({"filename": filename, "data": data}, ensure_ascii=False, separators=(",", ":"))
        if self.scan_state != payload:
            self.scan_state = payload
            window.stpalScanDocument = payload
            window.dispatchEvent(window.Event.new("stpal-scan-document"))

    def scan_pick(self, event):
        if self.mode != "scan":
            return
        identifier = int(event.detail)
        if any(box["id"] == identifier and box.get("kind") not in MARKERS for box in self.boxes):
            self.selection = (identifier,)
            self.render()

    def apply_reconstruction(self, event):
        detail = event.detail
        if self.mode != "reconstruct" or self.working:
            detail.error = "Switch to Reconstruct from Scan Log to open the result."
            return
        try:
            parsed = read_document(json.loads(str(detail.payload)), self.rules)
            boxes = parsed["boxes"]
            self.finish_drag(False)
            self.finish_face(False)
            self.pending = None
            self.commit(boxes, pallet=parsed["pallet_dims"], name=f"Reconstructed · {detail.name}",
                        selected=boxes[0]["id"] if boxes else None, fit=bool(getattr(detail, "fit", True)))
            detail.count = len(boxes)
            detail.height = max((upper(box)[2] for box in boxes), default=0)
            detail.collisions = len(overlapping_ids(boxes))
            detail.accepted = True
        except ValueError as error:
            detail.error = str(error)

    def box(self):
        return next((box for box in self.boxes if box["id"] == self.selected), None)

    def render_inspector(self, overlapping, occluded):
        box = self.box()
        multi = len(self.selection) > 1
        el("inspector-body").hidden = box is None
        el("inspector-empty").hidden = box is not None
        text("selection-id", f"{len(self.selection)} selected" if multi else f"#{self.selected}" if box else "—")
        if not box:
            return
        custom = box["type"] == "CUSTOM"
        kind = box.get("kind")
        label = {SPAWNER: "Spawner", OVERFLOW: "Overflow", SUBSTITUTE: "Substitute"}.get(kind, "Type")
        text("selected-name", "Multiple boxes" if multi else "Custom box" if custom and not kind
             else f"{label} {box['type']}")
        details = self.rules.get(box["type"], {}).get("code") or ("Custom dimensions" if custom else "Box")
        if kind == SPAWNER:
            details = f"Multiple {box['multiple']} · Shared limit {box['limit'] or 'unlimited'}"
        if kind == SUBSTITUTE:
            details = (f"{len(self.substitute_members([box]))} linked · {box['chance']}% chance"
                       f" · Multiple {box['multiple']} · Limit {box['limit'] or 'unlimited'}")
        if kind in (SPAWNER, SUBSTITUTE) and box.get("priority"):
            details += f" · Priority {box['priority']}"
        members = batch_members(self.boxes).get(box.get("batch"), [])
        if kind == OVERFLOW:
            details = f"Overflow for {len(members)} spawner{'s' if len(members) != 1 else ''}"
        text("selected-code", "Position is relative to the active box" if multi else details)
        el("selection-icon").classList.toggle("dark", custom)
        el("selection-icon").classList.toggle("spawner-icon", not multi and kind == SPAWNER)
        el("selection-icon").classList.toggle("remainder-icon", not multi and kind == OVERFLOW)
        el("single-dims").hidden = el("single-label").hidden = multi
        for index, axis in enumerate("xyz"):
            el(f"pos-{axis}").value = str(box["corner_pos"][index])
            el(f"pos-{axis}").disabled = not self.editable
            text(f"dim-{axis}", box["dims"][index])
        el("label-normal").value = box["normal"]
        el("label-normal").disabled = not self.editable
        hidden_label = box["id"] in occluded
        overlap = box["id"] in overlapping
        text("label-state", "Overlapping another box" if overlap else "Label occluded" if hidden_label else "Label clear")
        el("label-state").classList.toggle("blocked", overlap or hidden_label)
        selection = self.selected_boxes()
        el("duplicate").disabled = not self.can_add(selection) or (not multi and kind in (OVERFLOW, SUBSTITUTE))
        el("delete").disabled = not self.editable or (not multi and kind == OVERFLOW)
        el("save-group").disabled = not self.editable
        el("edit-spawner").hidden = multi or kind not in (SPAWNER, SUBSTITUTE)
        el("edit-spawner").disabled = not self.editable
        el("add-substitute").hidden = kind not in MARKERS
        el("add-substitute").disabled = not self.editable
        text("substitution-label", "Add substitute" if box.get("batch") in self.substituted_batches()
             else "Box substitution")
        selector = el("batch-marker")
        el("batch-marker-field").hidden = multi or box.get("batch") not in self.substituted_batches()
        if not el("batch-marker-field").hidden:
            labels = {SPAWNER: "Spawner", OVERFLOW: "Overflow", SUBSTITUTE: "Substitute"}
            selector.innerHTML = "".join(
                f'<option value="{item["id"]}">{labels[item["kind"]]} {escape(item["type"])} #{item["id"]}</option>'
                for item in self.boxes if item.get("kind") in MARKERS and item.get("batch") == box["batch"]
            )
            selector.value = str(box["id"])
        alternate_link = bool(self.substitute_selection())
        el("link-spawners").hidden = not alternate_link and sum(item.get("kind") == SPAWNER for item in selection) < 2
        text("link-spawner-label", "Link substitutes" if alternate_link else "Link spawners")
        alternate_unlink = not multi and kind == SUBSTITUTE and len(self.substitute_members([box])) > 1
        el("unlink-spawner").hidden = not alternate_unlink and (multi or kind != SPAWNER or len(members) < 2)
        text("unlink-spawner-label", "Unlink substitute" if alternate_unlink else "Unlink spawner")
        el("link-spawners").disabled = el("unlink-spawner").disabled = not self.editable
        el("overflow-field").hidden = multi or kind != OVERFLOW
        el("overflow-direction").disabled = not self.editable
        if kind == OVERFLOW:
            el("overflow-direction").value = box["direction"]

    def render_palette(self):
        cards = []
        for name, rule in self.rules.items():
            label = escape(name)
            dimensions = " × ".join(map(str, rule["dims"]))
            cards.append(f'<button class="box-card" data-type="{label}" title="Add type {label}">'
                         f'<span class="box-icon"><i data-lucide="package"></i></span>'
                         f'<b>Type {label}</b><span>{dimensions}</span></button>')
        cards.append('<button id="custom" class="box-card custom" data-type="CUSTOM">'
                     '<span class="box-icon"><i data-lucide="plus"></i></span><b>Custom</b><span>Custom size</span></button>')
        el("palette").innerHTML = "".join(cards)
        window.refreshIcons()

    def render_mode(self):
        text("mode-description", DESCRIPTIONS[self.mode])
        scanning = self.mode == "scan"
        el("palette-section").hidden = el("groups-section").hidden = self.mode in ("visualize", "scan")
        el("scan-panel").hidden = el("scan-log").hidden = not scanning
        el("reconstruct-panel").hidden = self.mode != "reconstruct"
        el("inspector-head").hidden = scanning
        el("batch-settings").hidden = self.mode != "batch"
        el("generate").hidden = self.mode == "batch"
        el("generator").hidden = self.mode not in ("groups", "batch")
        self.render_groups()
        self.render_counts()

    def render_counts(self):
        if self.mode == "batch":
            self.render_batch_ranges()
        quota = self.mode == "quota"
        hidden = self.mode in ("sandbox", "visualize", "batch", "scan", "reconstruct")
        el("quantities").hidden = hidden
        if hidden:
            return
        counts = self.quotas if quota else self.group_quantities()
        names = (*self.rules, "CUSTOM") if quota else self.group_types()
        text("quantity-title", "Box quotas" if quota else "Target counts")
        el("count-fields").innerHTML = "".join(
            f'<label class="field-row"><span>{escape(name)}</span>'
            f'<input type="number" step="1" min="0" data-type="{escape(name)}"'
            f' aria-label="{escape(name)} count" value="{counts.get(name, 0)}">'
            f'<span class="field-unit remaining"></span></label>' for name in names
        )
        self.refresh_counts()

    def refresh_counts(self):
        existing = solid_counts(self.boxes)
        for card in all_elements(".box-card"):
            card.disabled = not self.can_spawn(str(card.dataset.type), existing)
        for field in all_elements("#count-fields input"):
            field.disabled = self.working
            name = str(field.dataset.type)
            remaining = field.parentElement.querySelector(".remaining")
            if self.mode == "quota":
                remaining.textContent = f"{max(0, self.quotas.get(name, 0) - existing[name])} left"
            else:
                remaining.textContent = ""

    def can_spawn(self, name, existing=None):
        if not self.editable:
            return False
        if self.mode != "quota":
            return True
        if existing is None:
            existing = solid_counts(self.boxes)
        return existing[name] < self.quotas.get(name, 0)

    def can_add(self, boxes):
        if not self.editable:
            return False
        if self.mode != "quota":
            return True
        current = solid_counts(self.boxes)
        return all(current[name] + count <= self.quotas.get(name, 0)
                   for name, count in solid_counts(boxes).items())

    def change_mode(self, event):
        if self.working:
            return
        self.finish_drag(False)
        self.finish_face(False)
        self.pending = None
        self.mode = str(event.target.value)
        self.render_mode()
        self.render()

    def count_change(self, event):
        field = event.target
        name = str(field.dataset.type)
        counts = self.quotas if self.mode == "quota" else self.group_targets
        try:
            counts[name] = integer(int(str(field.value)), "Count")
        except ValueError:
            fallback = self.group_quantities() if self.mode == "groups" else counts
            field.value = str(fallback.get(name, 0))
            self.notice("Enter a nonnegative whole count.", True)
        self.render()

    def toggle_snap(self):
        menu = el("snap-menu")
        menu.hidden = not menu.hidden
        el("snap").setAttribute("aria-expanded", str(not menu.hidden).lower())

    def close_popover(self, event):
        if not el("snap-menu").hidden and not (
            el("snap-menu").contains(event.target) or el("snap").contains(event.target)
        ):
            self.toggle_snap()

    def change_snap(self, option, event):
        self.snap[option] = bool(event.target.checked)
        el("snap").classList.toggle("active", any(self.snap.values()))

    def set_xray(self, enabled):
        self.finish_drag(False)
        self.xray = enabled
        self.render()

    def toggle_force(self):
        if self.editable:
            self.finish_drag(False)
            self.force = not self.force
            self.render()

    def toggle_idle(self):
        self.idle = not self.idle
        self.scene.setIdle(self.idle)
        self.render()

    def set_view(self, view):
        self.finish_drag(False)
        self.finish_face(False)
        self.scene.cancelSelection()
        self.view = view
        if view in ("top", "front"):
            self.orthographic = True
        self.scene.fit(view, self.orthographic)
        self.render()

    def toggle_projection(self):
        self.finish_drag(False)
        self.finish_face(False)
        self.scene.cancelSelection()
        self.orthographic = not self.orthographic
        self.scene.setProjection(self.orthographic)
        self.render()

    def new(self):
        if not self.working:
            self.finish_drag(False)
            self.finish_face(False)
            self.commit([], pallet=self.spec["pallet_dims"], name="Untitled pallet", fit=True)

    def assign_ids(self, boxes, existing=None):
        existing = self.boxes if existing is None else existing
        used = {box["id"] for box in existing} | {box["batch"] for box in existing if "batch" in box}
        next_id = max(0, max(used, default=0)) + 1
        fresh = []
        for box in boxes:
            if next_id > SAFE_INTEGER:
                next_id = 1
            while next_id in used:
                next_id += 1
            fresh.append(dict(box, id=next_id))
            used.add(next_id)
            next_id += 1
        mapping = {}
        for box in fresh:
            if box.get("kind") == SPAWNER and "batch" in box:
                mapping.setdefault(box["batch"], box["id"])
        return [dict(box, batch=mapping[box["batch"]]) if box.get("batch") in mapping else box for box in fresh
                if box.get("kind") not in (OVERFLOW, SUBSTITUTE) or box.get("batch") in mapping]

    def append(self, boxes, *, fit=False):
        if not self.can_add(boxes):
            raise ValueError("This operation exceeds the available box quota.")
        for box in boxes:
            self.validate_extents(box)
        fresh = self.assign_ids(boxes)
        self.commit([*self.boxes, *fresh], selected=[box["id"] for box in fresh], fit=fit)

    def palette_click(self, event):
        card = event.target.closest("[data-type]")
        if card is None:
            return
        name = str(card.dataset.type)
        if not self.can_spawn(name):
            return
        if name == "CUSTOM":
            self.open_dialog("custom")
        else:
            try:
                self.add_box(name, self.rules[name]["dims"])
            except ValueError as error:
                self.notice(str(error), True)

    def find_position(self, template, desired):
        """Try deck and exposed box tops at critical horizontal edges."""
        existing = [box for box in self.boxes if box.get("kind") != SUBSTITUTE]
        dims = template["dims"]
        limit = [tuple(sorted((0, self.pallet[i] - dims[i]))) for i in (0, 1)]
        axes = [set(bounds) for bounds in limit]
        for axis in (0, 1):
            axes[axis].add(constrain_axis(desired[axis], axis, dims[axis], self.pallet))
        for other in existing:
            for axis in (0, 1):
                for edge in (other["corner_pos"][axis], upper(other)[axis]):
                    axes[axis].update(value for value in (edge, edge - dims[axis])
                                      if limit[axis][0] <= value <= limit[axis][1])
        levels = sorted({0, *(upper(box)[2] for box in existing)})
        if self.force:
            return (*[constrain_axis(desired[i], i, dims[i], self.pallet) for i in (0, 1)], max(0, desired[2]))
        xy = sorted(((x, y) for x in axes[0] for y in axes[1]),
                    key=lambda pos: (sum(abs(pos[i] - desired[i]) for i in (0, 1)), pos))
        for z in sorted(levels, key=lambda value: (abs(value - desired[2]), value)):
            for x, y in xy:
                candidate = dict(template, corner_pos=(x, y, z))
                if (z == 0 or any(supports(other, candidate) for other in existing)) and not any(
                    intersects(candidate, other) for other in existing
                ):
                    return x, y, z
        return None

    def add_box(self, name, dims, normal=None, desired=None, **attributes):
        if not self.can_add([dict(attributes, type=name)]):
            raise ValueError(f"No {name} boxes remain in the quota.")
        self.finish_drag(False)
        rule = self.rules.get(name, DEFAULT_RULE)
        if desired is None:
            width, length, _ = self.pallet
            target = {"front_left": (0, 0), "front_right": (width - dims[0], 0),
                      "back": (0, length - dims[1]), "any": ((width - dims[0]) // 2, (length - dims[1]) // 2)}
            desired = (*target[rule["default_zone"]], 0)
        box = dict(attributes, type=name, dims=tuple(dims), explicit_normal=normal is not None)
        position = self.find_position(box, desired)
        if position is None:
            raise ValueError("No supported position was found for this box.")
        box.update(corner_pos=position,
                   normal=normal or default_normal(rule, position, dims, self.pallet[0]))
        self.append([box], fit=any(d > max(self.pallet) for d in dims))

    @staticmethod
    def validate_extents(box):
        if any(abs(value + size) > SAFE_INTEGER for value, size in zip(box["corner_pos"], box["dims"])):
            raise ValueError("This placement exceeds the browser's integer range.")

    def duplicate(self):
        selected = [box for box in self.transform_boxes() if box.get("kind") != OVERFLOW]
        if not selected or not self.can_add(selected):
            return
        self.finish_drag(False)
        self.finish_face(False)
        copies = {}
        keys = {box["batch"] for box in selected if box.get("kind") == SPAWNER} & self.substituted_batches()
        for key in keys:
            batch = [box for box in selected if box.get("kind") in (SPAWNER, SUBSTITUTE) and box["batch"] == key]
            floor = min(box["corner_pos"][2] for box in batch)
            top = max((upper(other)[2] for other in self.boxes if other.get("kind") != SUBSTITUTE
                       and any(intersects(box, other, (0, 1)) for box in batch)), default=floor)
            copies.update((box["id"], translated(box, (0, 0, top - floor))) for box in batch)
        for box in sorted(selected, key=lambda item: (item["corner_pos"][2], item["id"])):
            if box["id"] in copies or box.get("kind") == SUBSTITUTE:
                continue
            x, y, _ = box["corner_pos"]
            copy = dict(box, corner_pos=(x, y, upper(box)[2]), explicit_normal=True)
            while True:
                blockers = [upper(other)[2] for other in (*self.boxes, *copies.values())
                            if template_intersects(copy, other)]
                if not blockers:
                    break
                copy["corner_pos"] = (x, y, max(blockers))
            copies[box["id"]] = copy
        try:
            if copies:
                self.append([copies[box["id"]] for box in selected if box["id"] in copies])
        except ValueError as error:
            self.notice(str(error), True)

    def delete(self):
        if self.editable and self.selection:
            self.finish_drag(False)
            self.finish_face(False)
            try:
                self.commit([box for box in self.boxes if box["id"] not in self.selection])
            except ValueError as error:
                self.notice(str(error), True)

    def mirror_pallet(self, axis):
        if self.working or self.mode == "scan" or not self.boxes:
            return
        self.finish_drag(False)
        self.finish_face(False)
        self.pending = None
        self.commit(mirrored(self.boxes, self.pallet, axis), selected=self.selection)

    def drop(self):
        if not self.editable:
            return
        self.finish_drag(False)
        self.finish_face(False)
        keys = self.substituted_batches()
        fixed = {box["id"] for box in self.boxes if box.get("kind") in MARKERS and box.get("batch") in keys}
        kept = [box for box in self.boxes if box["id"] not in fixed or box.get("kind") != SUBSTITUTE]
        settled = {box["id"]: box for box in gravity(kept, fixed)}
        boxes = [settled.get(box["id"], box) for box in self.boxes]
        try:
            for box in boxes:
                self.validate_extents(box)
        except ValueError as error:
            self.notice(str(error), True)
            return
        moved = sum(a["corner_pos"] != b["corner_pos"] for a, b in zip(self.boxes, boxes))
        self.commit(boxes, selected=self.selection)
        self.notice(f"Settled {moved} box{'es' if moved != 1 else ''}." if moved else "All boxes are already settled.")

    def replace_selected(self, candidates):
        originals = {box["id"]: box for box in self.boxes}
        try:
            for candidate in candidates:
                self.validate_extents(candidate)
        except ValueError as error:
            self.notice(str(error), True)
            self.render()
            return
        changed = [box for box in candidates if any(box[key] != originals[box["id"]][key]
                                                    for key in ("corner_pos", "dims"))]
        if changed and not self.force and self.collides(candidates):
            self.notice("Placement blocked by another box. Enable Allow Overlap to force it.", True)
            self.render()
            return
        updated = {box["id"]: box for box in candidates}
        try:
            self.commit([updated.get(box["id"], box) for box in self.boxes], selected=self.selection)
        except ValueError as error:
            self.notice(str(error), True)
            self.render()

    def collides(self, candidates):
        moved = {box["id"] for box in candidates}
        outside = [box for box in self.boxes if box["id"] not in moved]
        return any(template_intersects(box, other) for box in candidates for other in outside)

    def with_position(self, box, position):
        updated = dict(box, corner_pos=position)
        if box.get("kind") == SUBSTITUTE and position != box["corner_pos"]:
            updated["auto_position"] = False
        rule = self.rules.get(box["type"], DEFAULT_RULE)
        if not box.get("explicit_normal") and rule["default_normal"] == "OUTER_X":
            updated["normal"] = default_normal(rule, position, box["dims"], self.pallet[0])
        return updated

    def numeric_move(self, axis):
        box = self.box()
        if not box or not self.editable:
            return
        name = f"pos-{'xyz'[axis]}"
        try:
            value = input_integer(name, -SAFE_INTEGER if axis < 2 else 0)
        except ValueError as error:
            self.notice(str(error), True)
            el(name).value = str(box["corner_pos"][axis])
            return
        position = list(box["corner_pos"])
        position[axis] = constrain_axis(value, axis, box["dims"][axis], self.pallet)
        self.move_selection(axis, position[axis] - box["corner_pos"][axis])

    @staticmethod
    def accept_input(event):
        if event.key == "Enter":
            event.preventDefault()
            event.target.blur()

    def change_normal(self, event):
        box = self.box()
        if self.editable and box:
            self.replace_selected([dict(box, normal=str(event.target.value), explicit_normal=True)])

    def change_overflow(self, event):
        box = self.box()
        direction = str(event.target.value)
        if self.editable and box and box.get("kind") == OVERFLOW and direction in NORMALS:
            self.replace_selected([dict(box, direction=direction)])

    def choose_batch_marker(self, event):
        identifier = int(event.target.value)
        if any(box["id"] == identifier for box in self.boxes):
            self.selection = (identifier,)
            self.render()

    def substitute_selection(self):
        selected = self.selected_boxes()
        if (len(selected) >= 2 and all(box.get("kind") == SUBSTITUTE for box in selected)
                and len({box["batch"] for box in selected}) == 1):
            return selected
        return []

    def substitute_members(self, selected):
        keys = {substitute_key(box) for box in selected}
        return [box for box in self.boxes if box.get("kind") == SUBSTITUTE and substitute_key(box) in keys]

    def link_substitutes(self, settings):
        members = self.substitute_members(self.substitute_selection())
        if len(members) < 2:
            raise ValueError("Select at least two substitutes from the same primary batch.")
        used = {box["cluster"] for box in self.boxes if box.get("kind") == SUBSTITUTE
                and box["batch"] == members[0]["batch"] and "cluster" in box}
        cluster = next(value for value in range(1, len(used) + 2) if value not in used)
        identifiers = {box["id"] for box in members}
        boxes = [dict(box, **settings, cluster=cluster, auto_position=False) if box["id"] in identifiers else box
                 for box in self.boxes]
        self.commit(boxes, selected=self.selection)
        self.notice(f"Linked {len(members)} substitute spawners.")

    def link_spawners(self, multiple, limit):
        selection = [box for box in self.selected_boxes() if box.get("kind") == SPAWNER]
        if not self.editable or len(selection) < 2:
            return
        active = selection[-1]
        keys = {box["batch"] for box in selection}
        members = [box for box in self.boxes if box.get("kind") == SPAWNER and box["batch"] in keys]
        if len({(box["type"], box["corner_pos"][2]) for box in members}) != 1:
            raise ValueError("Link spawners of the same parcel type on the same level.")
        target = active["batch"]
        overflow = next((box for box in self.boxes if box.get("kind") == OVERFLOW and box["batch"] == target),
                        next((box for box in self.boxes if box.get("kind") == OVERFLOW and box["batch"] in keys), None))
        if len({box["batch"] for box in self.boxes if box.get("kind") == SUBSTITUTE and box["batch"] in keys}) > 1:
            raise ValueError("Both primary batches have substitution layouts. Remove one layout before linking them.")
        boxes = []
        for box in self.boxes:
            if box.get("kind") == SPAWNER and box["batch"] in keys:
                boxes.append(dict(box, batch=target, multiple=multiple, limit=limit))
            elif box.get("kind") == SUBSTITUTE and box["batch"] in keys:
                boxes.append(dict(box, batch=target))
            elif box.get("kind") != OVERFLOW or box["batch"] not in keys:
                boxes.append(box)
            elif box is overflow:
                boxes.append(dict(box, batch=target))
        self.commit(boxes, selected=self.selection)
        self.notice(f"Linked {len(members)} spawners. Shared multiple {multiple} · limit {limit or 'unlimited'}.")

    def unlink_spawner(self):
        box = self.box()
        if not self.editable or not box:
            return
        if box.get("kind") == SUBSTITUTE and "cluster" in box:
            updated = {key: value for key, value in box.items() if key != "cluster"}
            self.replace_selected([updated])
        elif box.get("kind") == SPAWNER:
            key = self.assign_ids([{}])[0]["id"]
            self.replace_selected([dict(box, batch=key)])

    def bounded_delta(self, axis, delta, boxes):
        if axis == 2:
            return max(delta, -min(box["corner_pos"][2] for box in boxes))
        low, high = bounds(boxes)
        minimum, maximum = sorted((-low[axis], self.pallet[axis] - high[axis]))
        # Imported assemblies may already overhang. Let them move back in.
        return max(min(0, minimum), min(max(0, maximum), delta))

    def shifted_selection(self, boxes, axis, delta):
        return [self.with_position(box, tuple(value + (delta if i == axis else 0)
                                              for i, value in enumerate(box["corner_pos"]))) for box in boxes]

    def move_selection(self, axis, delta):
        boxes = self.transform_boxes()
        box = boxes[-1]
        if len(boxes) > 1:
            delta = self.bounded_delta(axis, delta, boxes)
        else:
            start = box["corner_pos"][axis]
            delta = constrain_axis(start + delta, axis, box["dims"][axis], self.pallet) - start
        self.replace_selected(self.shifted_selection(boxes, axis, delta))

    def rotate_box(self, axis, sign):
        box = self.box()
        if not self.editable or not box:
            return
        self.finish_drag(False)
        self.finish_face(False)
        boxes = self.transform_boxes()
        if len(boxes) > 1:
            pivot, _ = bounds(boxes)
            turned = [quarter_turn(dict(item, auto_position=False) if item.get("kind") == SUBSTITUTE else item,
                                    axis, pivot, sign) for item in boxes]
            low, high = bounds(turned)
            delta = tuple(constrain_axis(pivot[i], i, high[i] - low[i], self.pallet) - low[i]
                          for i in range(3))
            self.replace_selected([translated(item, delta) for item in turned])
            return
        dims, normal = rotate(box["dims"], box["normal"], axis, sign)
        position = tuple(constrain_axis(value, i, dims[i], self.pallet) if dims[i] != box["dims"][i] else value
                         for i, value in enumerate(box["corner_pos"]))
        candidate = dict(box, dims=dims, normal=normal, corner_pos=position, explicit_normal=True)
        if box.get("kind") == OVERFLOW:
            _, candidate["direction"] = rotate(box["dims"], box["direction"], axis, sign)
        if box.get("kind") == SUBSTITUTE:
            candidate["auto_position"] = False
        self.replace_selected([candidate])

    def pick(self, ox, oy, oz, dx, dy, dz, additive):
        if self.working:
            return
        identifier = self.pick_template((ox, oy, oz), (dx, dy, dz))
        if additive and identifier is not None:
            self.selection = (tuple(value for value in self.selection if value != identifier)
                              if identifier in self.selection else (*self.selection, identifier))
        elif not additive:
            self.selection = (identifier,) if identifier is not None else ()
        self.pending = None
        self.render()

    def pick_template(self, origin, direction):
        if self.mode == "scan":
            return pick_box(origin, direction, [box for box in self.boxes if box.get("kind") not in MARKERS], self.pallet)
        ghosts = self.substituted_batches()
        visible = [box for box in self.boxes if box.get("kind") not in (SPAWNER, OVERFLOW)
                   or box.get("batch") not in ghosts]
        hit = pick_box(origin, direction, visible, self.pallet)
        return hit if hit is not None else pick_box(origin, direction, self.boxes, self.pallet)

    def select_rect(self, encoded, additive):
        if self.working:
            return
        hits = set(json.loads(encoded))
        existing = self.selection if additive else ()
        self.selection = (*existing, *(box["id"] for box in self.boxes
                                        if box["id"] in hits and box["id"] not in existing))
        self.pending = None
        self.render()

    def toggle_paint(self):
        if self.editable:
            self.finish_drag(False)
            self.finish_face(False)
            self.paint_enabled = not self.paint_enabled
            self.render()

    def start_face(self, ox, oy, oz, dx, dy, dz):
        if not self.editable:
            return False
        origin, direction = (ox, oy, oz), (dx, dy, dz)
        hit = self.pick_template(origin, direction)
        if hit is None:
            return False
        if hit not in self.selection:
            return False
        box = next(item for item in self.boxes if item["id"] == hit)
        if box.get("kind") in (OVERFLOW, SUBSTITUTE):
            return False
        low, high = box["corner_pos"], upper(box)
        distance = ray_hit(origin, direction, low, high)
        point = tuple(a + distance * v for a, v in zip(origin, direction))
        axis = min(range(3), key=lambda i: (abs(point[i] - (low[i] if direction[i] > 0 else high[i])),
                                           -abs(direction[i])))
        if abs(direction[axis]) < 1e-8:
            return False
        sign = -1 if direction[axis] > 0 else 1
        self.paint = {"box": box, "axis": axis, "sign": sign, "copies": []}
        return json.dumps({"point": point, "axis": axis, "sign": sign, "dims": box["dims"]})

    def move_face(self, across, distance, dragged):
        if not self.paint:
            return
        work = self.paint
        box, axis, sign = work["box"], work["axis"], work["sign"]
        offsets = [(axis, sign, 0, 0)]
        if dragged:
            length = min(100, max(1, floor(abs(distance) + .5)))
            step = 1 if distance >= 0 else -1
            if across == axis:
                offsets = [(axis, sign * index, axis, 0) for index in range(1, length + 1)]
            elif axis == 2:
                offsets = [(across, step * index, axis, 0) for index in range(1, length + 1)]
            else:
                offsets = [(axis, sign, across, step * index) for index in range(length + 1)]
        copies = []
        for normal_axis, normal_step, tangent, tangent_step in offsets:
            delta = [0, 0, 0]
            delta[normal_axis] += normal_step * box["dims"][normal_axis]
            delta[tangent] += tangent_step * box["dims"][tangent]
            candidate = dict(translated(box, delta), explicit_normal=True)
            candidate.pop("batch", None)
            candidate.pop("id", None)
            position = candidate["corner_pos"]
            if position[2] < 0 or any(delta[i] and constrain_axis(position[i], i, box["dims"][i], self.pallet)
                                      != position[i] for i in (0, 1)):
                break
            if not self.force and any(intersects(candidate, other) for other in self.boxes):
                break
            if not self.can_add([*copies, candidate]):
                break
            copies.append(candidate)
        work["copies"] = copies
        self.scene.previewFaces(json.dumps(copies))

    def finish_face(self, commit):
        if not self.paint:
            return
        copies = self.paint["copies"]
        self.paint = None
        self.scene.previewFaces("[]")
        self.scene.releaseFace()
        if commit:
            try:
                if not copies:
                    raise ValueError("This face has no room for a matching box or its quota is exhausted.")
                self.append(copies)
            except ValueError as error:
                self.notice(str(error), True)

    def record_mouse(self, event):
        self.mouse = (event.clientX, event.clientY)

    def start_drag(self, axis, x, y, vx, vy):
        box = self.box()
        if not box or not self.editable or self.drag:
            return
        if hypot(vx, vy) < .02:
            self.notice("This axis points into the camera. Use another view or type a position.", True)
            return
        self.drag = {"boxes": self.transform_boxes(), "axis": axis, "screen": (x, y),
                     "vector": (vx, vy), "result": None}
        self.scene.setDragging(True)

    def move_drag(self, x, y):
        if not self.drag:
            return
        drag = self.drag
        axis = drag["axis"]
        vx, vy = drag["vector"]
        sx, sy = drag["screen"]
        delta = ((x - sx) * vx + (y - sy) * vy) / (vx * vx + vy * vy)
        boxes = drag["boxes"]
        box = boxes[-1]
        if abs(delta) < .15:
            step, guides = 0, []
        else:
            moved = {item["id"] for item in boxes}
            others = [other for other in self.boxes if other["id"] not in moved and (
                other.get("kind") != SUBSTITUTE or
                box.get("kind") == SUBSTITUTE and box["batch"] == other["batch"]
            )]
            raw = list(box["corner_pos"])
            raw[axis] += delta
            position, guides = snap_position(box, raw, (axis,), others, self.pallet, self.snap)
            step = position[axis] - box["corner_pos"][axis]
            candidates = [(step, guides)] if guides and (
                len(boxes) == 1 or self.bounded_delta(axis, step, boxes) == step) else []
            for member in boxes[:-1]:
                start = member["corner_pos"]
                raw = list(start)
                raw[axis] += delta
                position, marks = snap_position(member, raw, (axis,), others, self.pallet, self.snap)
                shift = position[axis] - start[axis]
                if marks and self.bounded_delta(axis, shift, boxes) == shift:
                    candidates.append((shift, marks))
            if candidates:
                step, guides = min(candidates, key=lambda match: abs(match[0] - delta))
        if len(boxes) > 1:
            bounded = self.bounded_delta(axis, step, boxes)
            if bounded != step:
                guides = []
            step = bounded
        preview = self.shifted_selection(boxes, axis, step)
        drag["result"] = self.shifted_selection(boxes, axis, round(step))
        invalid = not self.force and self.collides(preview)
        self.scene.preview(json.dumps({"boxes": preview, "position": preview[-1]["corner_pos"],
                                       "guides": guides, "invalid": invalid}))
        el(f"pos-{'xyz'[axis]}").value = f"{preview[-1]['corner_pos'][axis]:.2f}".rstrip("0").rstrip(".")

    def finish_drag(self, commit):
        if not self.drag:
            return
        finish = self.drag["result"]
        self.drag = None
        self.scene.setDragging(False)
        self.scene.preview("")
        if commit and finish is not None:
            self.replace_selected(finish)
        else:
            self.render()

    def key(self, event):
        key = SHORTCUT_CODES.get(str(event.code), str(event.key).lower())
        if el("dialog").open or el("photo-dialog").open or event.target is None or event.isComposing:
            return
        if key == "escape":
            self.pending = None
            self.finish_drag(False)
            self.finish_face(False)
            self.scene.cancelSelection()
            if not el("snap-menu").hidden:
                self.toggle_snap()
            return
        tag = str(getattr(event.target, "tagName", "")).lower()
        if tag in ("input", "select", "textarea") or getattr(event.target, "isContentEditable", False):
            return
        if event.altKey:
            return
        if (event.ctrlKey or event.metaKey) and key == "a":
            event.preventDefault()
            if not self.working:
                self.finish_drag(False)
                self.finish_face(False)
                self.scene.cancelSelection()
                self.select_rect(json.dumps([box["id"] for box in self.boxes]), False)
            return
        if event.ctrlKey or event.metaKey:
            if key in ("z", "y") and not self.working:
                event.preventDefault()
                self.history(key == "y" or event.shiftKey)
            elif key == "d" and self.editable:
                event.preventDefault()
                self.duplicate()
            return
        if not self.editable:
            return
        if not self.box():
            return
        if self.drag:
            if key == "enter":
                event.preventDefault()
                self.finish_drag(True)
            return
        if key in ("g", "r"):
            event.preventDefault()
            self.pending = key
            self.notice("Move on X, Y, or Z" if key == "g" else "Rotate +90° on X, Y, or Z")
        elif len(key) == 1 and key in "xyz" and self.pending:
            event.preventDefault()
            axis = "xyz".index(key)
            action, self.pending = self.pending, None
            if action == "r":
                self.rotate_box(axis, 1)
            else:
                viewport = el("viewport").getBoundingClientRect()
                x, y = self.mouse or (viewport.left + viewport.width / 2, viewport.top + viewport.height / 2)
                vector = self.scene.axisProjection(axis)
                self.start_drag(axis, x, y, vector[0], vector[1])
        elif key in ("delete", "backspace"):
            event.preventDefault()
            self.delete()
        elif key in ("arrowleft", "arrowright", "arrowup", "arrowdown", "pageup", "pagedown"):
            event.preventDefault()
            axis = 0 if key in ("arrowleft", "arrowright") else 1 if key in ("arrowup", "arrowdown") else 2
            sign = 1 if key in ("arrowright", "arrowup", "pageup") else -1
            self.move_selection(axis, sign * (10 if event.shiftKey else 1))

    def open_dialog(self, kind):
        if self.working or el("dialog").open:
            return
        self.finish_drag(False)
        self.finish_face(False)
        self.pending = None
        self.file_request += 1
        self.dialog_kind, self.import_name = kind, ""
        details = {
            "import": ("Import pallet", "Import pallet",
                       "Choose a pallet JSON file or paste its contents. The current pallet moves into undo history."),
            "spec": ("Edit box specification", "Apply specification",
                     "Edit the JSON or choose a replacement file. New boxes use these defaults. Existing boxes keep their dimensions."),
            "custom": ("Add custom box", "Add box", "Enter dimensions as whole centimetres."),
            "spawner": ("Add a parcel spawner", "Add spawner", ""),
            "edit-spawner": ("Edit parcel spawner", "Apply", ""),
            "add-substitute": ("Box substitution", "Add substitute", ""),
            "edit-substitute": ("Edit substitute", "Apply", ""),
            "link-spawners": ("Link spawners", "Link spawners", ""),
            "link-substitutes": ("Link substitutes", "Link substitutes", ""),
            "resolve": ("Calculate pallet spawners", "Calculate pallet", ""),
            "resolve-group": ("Calculate group spawners", "Add calculated group", ""),
            "save-group": ("Save selected boxes as a group", "Save group", ""),
            "delete-group": ("Delete saved group", "Delete group", ""),
            "groups-import": ("Import saved groups", "Import groups", "Choose or paste an exported group library."),
            "export-groups": ("Export groups", "Done", ""),
            "help": ("Keyboard shortcuts", "Done", ""),
        }
        title, action, intro = details[kind]
        text("dialog-title", title)
        text("dialog-submit", action)
        el("dialog-error").hidden = True
        el("dialog-cancel").hidden = kind in ("help", "export-groups")
        if kind == "custom":
            fields = "".join(
                f'<label>{label}<input id="custom-{axis}" aria-label="{label}" type="number"'
                f' required min="1" step="1" value="{size}"></label>'
                for axis, label, size in zip("xyz", ("Width", "Length", "Height"), (30, 30, 20))
            )
            normals = "".join(f'<option value="{normal}">{normal.title()}</option>' for normal in NORMALS)
            content = (f'<p>{intro}</p><div class="custom-fields">{fields}</div>'
                       f'<label for="custom-normal">Label face</label><select id="custom-normal">{normals}</select>')
        elif kind in ("spawner", "edit-spawner", "link-spawners"):
            marker = (next(box for box in reversed(self.selected_boxes()) if box.get("kind") == SPAWNER)
                      if kind == "link-spawners" else self.box() if kind == "edit-spawner" else None)
            names = tuple(dict.fromkeys((*self.rules, *(box["type"] for box in self.boxes))))
            options = "".join(f'<option value="{escape(name)}">{escape(name)}</option>' for name in names)
            type_field = (f'<label>Parcel type<select id="spawner-type" {"disabled" if marker else ""}>'
                          f'{options}</select></label>') if kind != "link-spawners" else ""
            content = (type_field + self.spawner_fields(marker or {}, shared=True, priority=kind != "link-spawners")
                       + '<p>Priority changes the order within one parcel type. Higher numbers run first.</p>')
        elif kind in ("add-substitute", "edit-substitute", "link-substitutes"):
            marker = self.box() if kind != "add-substitute" else None
            self.substitute_batch = self.box()["batch"]
            type_field = ""
            if kind != "link-substitutes":
                names = dict.fromkeys((*self.rules, *(box["type"] for box in self.boxes if box.get("kind") != SUBSTITUTE)))
                if marker:
                    names[marker["type"]] = None
                options = "".join(f'<option value="{escape(name)}" {"selected" if marker and name == marker["type"] else ""}>'
                                  f'{escape(name)}</option>' for name in names)
                type_field = f'<label>Parcel type<select id="substitute-type">{options}</select></label>'
            shared = bool(kind == "link-substitutes" or marker and "cluster" in marker)
            settings = marker or {}
            content = (type_field + self.spawner_fields(settings, shared=shared, priority=False)
                       + f'<label>Minimum layers per activation<input id="substitute-layers"'
                       f' aria-label="Minimum layers per activation" type="number"'
                       f' min="1" max="300" step="1" value="{settings.get("min_layers", 1)}" required></label>'
                       + f'<label>Chance (%)<input id="substitute-chance" aria-label="Chance (%)" type="number"'
                       f' min="0" max="100" step="1" value="{settings.get("chance", 50)}" required></label>'
                       '<p>Linked substitutes keep their relative positions and spawn as complete layers after a full primary batch.</p>')
        elif kind in ("resolve", "resolve-group"):
            template = self.boxes if kind == "resolve" else self.groups[self.dialog_group]["boxes"]
            fixed = solid_counts(template)
            names = dict.fromkeys(box["type"] for box in template)
            fields = "".join(
                f'<label class="field-row"><span>{escape(name)}</span><input id="stock-{i}"'
                f' data-parcel="{escape(name)}" aria-label="{escape(name)} count"'
                f' type="number" min="{fixed[name]}" max="300" step="1"'
                f' value="{max(fixed[name], self.stock_counts.get(name, 0))}" required><span class="field-unit"></span></label>'
                for i, name in enumerate(names))
            content = ('<p>Enter total quantities including the fixed boxes in this layout.</p>'
                       f'{fields}<label>Max load height (cm)<input id="stock-height" aria-label="Maximum load height"'
                       f' type="number" min="1" max="10000" step="1" value="{self.load_height}"'
                       ' required></label>')
        elif kind == "save-group":
            content = ('<label>Group name<input id="group-name" type="text" maxlength="80"'
                       ' placeholder="e.g. Front columns" required></label>')
        elif kind == "delete-group":
            group = self.groups[self.dialog_group]["name"]
            content = f'<p>Remove “{escape(group)}” from the saved group library?</p>'
        elif kind == "export-groups":
            content = ('<div class="workspace-actions"><button type="button" class="button primary" id="group-save-file">Save JSON…</button>'
                       '<a id="group-download" class="button subtle">Download JSON</a>'
                       '<button type="button" class="button subtle" id="group-copy">Copy JSON</button></div>'
                       '<p id="group-export-status" role="status" aria-live="polite"></p>'
                       '<textarea id="exported-json" aria-label="Group JSON" spellcheck="false" readonly></textarea>')
        elif kind == "help":
            shortcuts = [
                ("<kbd>G</kbd> then <kbd>X</kbd>, <kbd>Y</kbd>, or <kbd>Z</kbd>", "Move on one axis. Click or press Enter to commit."),
                ("<kbd>R</kbd> then <kbd>X</kbd>, <kbd>Y</kbd>, or <kbd>Z</kbd>", "Rotate +90°. The curved arrows do the same."),
                ("<kbd>Shift</kbd> + click", "Add or remove a box from the selection."),
                ("Right-button drag", "Select boxes touching a rectangle. Shift adds to the selection."),
                ("Middle-button drag", "Pan the camera."),
                ("<kbd>Ctrl</kbd> <kbd>A</kbd>", "Select all boxes. On Mac use Command."),
                ("<kbd>←</kbd> <kbd>→</kbd> <kbd>↑</kbd> <kbd>↓</kbd>", "Move on X/Y by 1 cm. Shift moves by 10 cm."),
                ("<kbd>PgUp</kbd> / <kbd>PgDn</kbd>", "Move up or down by 1 cm."),
                ("<kbd>Ctrl</kbd> <kbd>Z</kbd> / <kbd>Y</kbd>", "Undo / redo. On Mac use Command."),
                ("<kbd>Ctrl</kbd> <kbd>D</kbd> / <kbd>Del</kbd>", "Stack duplicates or delete selected boxes."),
                ("<kbd>Esc</kbd>", "Cancel a move or exit a tool."),
            ]
            rows = "".join(f'<tr><th scope="row">{key}</th><td>{label}</td></tr>' for key, label in shortcuts)
            content = f'<table class="shortcut-table">{rows}</table>'
        else:
            content = (f'<p>{intro}</p><input id="load-file" type="file" accept=".json,application/json"'
                       ' aria-label="Choose a JSON file"><textarea id="json-text" spellcheck="false"'
                       ' aria-label="JSON contents" placeholder="Paste JSON here"></textarea>')
        el("dialog-content").innerHTML = content
        if kind == "spec":
            el("json-text").value = json.dumps(self.spec, indent=2, ensure_ascii=False)
        if kind == "custom":
            el("custom-normal").value = "FRONT"
        if kind == "edit-spawner":
            el("spawner-type").value = marker["type"]
        if kind == "spawner" and self.box():
            el("spawner-type").value = self.box()["type"]
        if kind == "export-groups":
            payload = json.dumps(self.group_data(self.export_selection), indent=2, ensure_ascii=False, allow_nan=False)
            el("exported-json").value = payload
            self.scene.prepareGroupExport(self.export_filename, payload)
        el("dialog").showModal()
        if kind == "add-substitute":
            self.render()

    @staticmethod
    def spawner_fields(marker, *, shared=False, priority=True):
        limit = marker.get("limit") or ""
        label = "Shared parcel limit" if shared else "Parcel limit"
        content = (f'<label>Batch multiple<input id="spawner-multiple" aria-label="Batch multiple"'
                   f' type="number" min="1" step="1" value="{marker.get("multiple", 1)}" required></label>'
                   f'<label>{label}<input id="spawner-limit" aria-label="{label}" type="number"'
                   f' min="1" step="1" placeholder="Unlimited" value="{limit}"></label>')
        if priority:
            content += (f'<label>Priority<input id="spawner-priority" aria-label="Priority" type="number"'
                        f' min="0" step="1" value="{marker.get("priority", 0)}" required></label>')
        return content

    def submit_substitute(self, edit, settings):
        key = self.substitute_batch
        old = self.box() if edit else None
        name = str(el("substitute-type").value)
        keep_shape = old is not None and old["type"] == name
        rule = old if keep_shape else self.rules.get(name) or next((box for box in self.boxes if box["type"] == name
                                                                    and box.get("kind") != SUBSTITUTE), None)
        if rule is None:
            raise ValueError("Choose a parcel type with known dimensions.")
        dims = rule["dims"]
        if old:
            shared = {box["id"] for box in self.substitute_members([old])}
            updated = dict(old, type=name, dims=dims, **settings)
            if not keep_shape:
                updated["normal"] = rule.get("normal") or default_normal(rule, old["corner_pos"], dims, self.pallet[0])
            self.commit([updated if box["id"] == old["id"] else dict(box, **settings)
                         if box["id"] in shared else box for box in self.boxes], selected=old["id"])
            return
        identifier = self.assign_ids([{}])[0]["id"]
        primary = batch_members(self.boxes)[key]
        marker = dict(id=identifier, kind=SUBSTITUTE, batch=key, type=name, dims=dims,
                      explicit_normal=True, auto_position=False, priority=0, **settings)
        marker = align_substitute(marker, primary)
        others = [box for box in self.boxes if box.get("kind") == SUBSTITUTE and box["batch"] == key]
        center = marker["corner_pos"]
        options = [center]
        for other in others:
            low, high = other["corner_pos"], upper(other)
            options.extend(((high[0], low[1], center[2]), (low[0] - dims[0], low[1], center[2]),
                            (low[0], high[1], center[2]), (low[0], low[1] - dims[1], center[2])))
        position = next((point for point in sorted(options, key=lambda p: sum(abs(x - y) for x, y in zip(p, center)))
                         if all(constrain_axis(point[i], i, dims[i], self.pallet) == point[i] for i in (0, 1))
                         and not any(intersects(dict(marker, corner_pos=point), other) for other in others)), None)
        if position is None:
            # Leave room to select and orient the new marker, even in a crowded template.
            position = (*tuple(constrain_axis(center[i], i, dims[i], self.pallet) for i in (0, 1)),
                        max([center[2], *(upper(other)[2] for other in others)]))
        marker.update(corner_pos=position, normal=rule.get("normal") or default_normal(
            rule, position, dims, self.pallet[0]))
        self.commit([*self.boxes, marker], selected=identifier)

    def dialog_closed(self, event):
        self.scene.releaseDownload()
        if self.dialog_kind == "add-substitute":
            self.render()

    def dialog_error(self, message):
        text("dialog-error", message)
        el("dialog-error").hidden = False

    def read_dialog_file(self, event):
        if event.target.id == "load-file" and event.target.files.length:
            self.file_request += 1
            asyncio.ensure_future(self.read_file(event.target.files.item(0), self.file_request))

    @staticmethod
    def read_load_height():
        try:
            return integer(int(str(window.localStorage.getItem(LOAD_HEIGHT_KEY))), "Load height", 1, 10000)
        except Exception:
            return DEFAULT_LOAD_HEIGHT

    def persist_load_height(self, height):
        self.load_height = height
        if str(el("max-height").value) != str(height):
            el("max-height").value = str(height)
        try:
            window.localStorage.setItem(LOAD_HEIGHT_KEY, str(height))
        except Exception:
            pass

    @staticmethod
    def load_stock():
        try:
            payload = window.localStorage.getItem(STOCK_KEY)
            stock = json.loads(str(payload)) if payload else {}
            return {name: n for name, n in stock.items() if type(n) is int and 0 <= n <= 300}
        except Exception:
            return {}

    def persist_stock(self, quantities):
        self.stock_counts.update(quantities)
        try:
            window.localStorage.setItem(STOCK_KEY, json.dumps(self.stock_counts, separators=(",", ":")))
        except Exception:
            pass

    def save_stock_input(self, event):
        field = event.target
        name = field.getAttribute("data-parcel")
        value = str(field.value)
        if field.id in ("max-height", "stock-height") and value.isdecimal() and 1 <= int(value) <= 10000:
            self.persist_load_height(int(value))
        elif name is not None and value.isdecimal() and int(field.min) <= int(value) <= 300:
            self.persist_stock({str(name): int(value)})

    async def read_file(self, file, request):
        try:
            contents = await file.text()
            if el("dialog").open and request == self.file_request:
                el("json-text").value = contents
                self.import_name = str(file.name)
                el("dialog-error").hidden = True
        except Exception:
            if el("dialog").open and request == self.file_request:
                self.dialog_error("The selected file could not be read.")

    def submit_dialog(self, event):
        event.preventDefault()
        kind = self.dialog_kind
        try:
            if kind == "custom":
                dims = tuple(input_integer(f"custom-{axis}", 1) for axis in "xyz")
                self.add_box("CUSTOM", dims, str(el("custom-normal").value))
            elif kind == "save-group":
                self.save_group(str(el("group-name").value).strip())
            elif kind == "delete-group":
                self.remove_group(self.dialog_group)
            elif kind in ("spawner", "edit-spawner", "link-spawners", "add-substitute", "edit-substitute", "link-substitutes"):
                multiple = input_integer("spawner-multiple", 1)
                limit = input_integer("spawner-limit", 1) if str(el("spawner-limit").value) else None
                attributes = {"kind": SPAWNER, "multiple": multiple, "limit": limit}
                if kind in ("spawner", "edit-spawner"):
                    attributes["priority"] = input_integer("spawner-priority")
                if kind in ("add-substitute", "edit-substitute", "link-substitutes"):
                    settings = dict(multiple=multiple, limit=limit, chance=input_integer("substitute-chance", 0, 100),
                                    min_layers=input_integer("substitute-layers", 1, 300))
                    if kind == "link-substitutes":
                        self.link_substitutes(settings)
                    else:
                        self.submit_substitute(kind == "edit-substitute", settings)
                elif kind == "link-spawners":
                    self.link_spawners(multiple, limit)
                elif kind == "edit-spawner":
                    selected = self.box()
                    self.commit([dict(box, **attributes) if box["id"] == selected["id"]
                                 else dict(box, multiple=multiple, limit=limit)
                                 if box.get("kind") == SPAWNER and box["batch"] == selected["batch"] else box
                                 for box in self.boxes], selected=self.selection)
                else:
                    name = str(el("spawner-type").value)
                    source = next((box for box in reversed(self.selected_boxes()) if box["type"] == name), None)
                    rule = self.rules.get(name) or next((box for box in self.boxes if box["type"] == name), None)
                    if not rule:
                        raise ValueError("Choose a parcel type.")
                    self.add_box(name, (source or rule)["dims"], (source or rule).get("normal"), **attributes)
            elif kind in ("resolve", "resolve-group"):
                self.calculate_spawners(kind == "resolve-group")
            elif kind in ("spec", "import", "groups-import"):
                data = json.loads(str(el("json-text").value))
                if kind == "spec":
                    spec = read_spec(data)
                    self.commit(spec=spec, pallet=spec["pallet_dims"], selected=self.selection, fit=True)
                    self.notice("Box specification updated.")
                elif kind == "import":
                    parsed = read_document(data, self.rules)
                    boxes = parsed["boxes"]
                    name = self.import_name
                    if name.lower().endswith(".json"):
                        name = name[:-5]
                    self.commit(boxes, pallet=parsed["pallet_dims"], name=name or "Imported pallet",
                                selected=boxes[0]["id"] if boxes else None, fit=True)
                    self.notice(f"Imported {len(boxes)} box{'es' if len(boxes) != 1 else ''}.")
                else:
                    groups = self.validate_groups(data)
                    self.active_groups.update(range(len(self.groups), len(self.groups) + len(groups)))
                    self.persist_groups([*self.groups, *groups])
                    self.notice(self.group_warning or f"Imported {len(groups)} groups.", bool(self.group_warning))
            el("dialog").close()
        except json.JSONDecodeError as error:
            self.dialog_error(f"Invalid JSON at line {error.lineno}, column {error.colno}. {error.msg}.")
        except ValueError as error:
            self.dialog_error(str(error))

    def download(self, filename, data):
        payload = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        self.scene.downloadJson(filename, payload)

    def export_pallet(self):
        self.download("pallet.json", pack_document(self.pallet, self.boxes, self.rules))

    def validate_groups(self, data):
        if not isinstance(data, dict) or type(data.get("version")) is not int or data["version"] != 1:
            raise ValueError("A group library needs version 1.")
        source = data.get("groups")
        if not isinstance(source, list) or not source:
            raise ValueError("The group library needs at least one group.")
        groups = []
        for item in source:
            name = item.get("name") if isinstance(item, dict) else None
            if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80:
                raise ValueError("Every group needs a name of 1–80 characters.")
            parsed = read_document({"pallet_dims": self.pallet, "boxes": item.get("boxes")}, self.rules)
            if not parsed["boxes"]:
                raise ValueError(f"Group {name} has no boxes.")
            boxes = normalized(parsed["boxes"])
            for box in boxes:
                self.validate_extents(box)
            group = {"name": name.strip(), "boxes": boxes}
            if "origin" in item:
                origin = triple(item["origin"], "Saved group origin", -SAFE_INTEGER)
                if origin[2] < 0:
                    raise ValueError("Saved group origin must be at or above the pallet deck.")
                group["origin"] = origin
            groups.append(group)
        return groups

    def load_groups(self):
        try:
            payload = window.localStorage.getItem(GROUP_KEY)
            return (self.validate_groups(json.loads(str(payload))) if payload else []), ""
        except Exception:
            return [], "The saved group library could not be loaded."

    def group_data(self, groups=None):
        return {"version": 1, "groups": [
            {**{key: group[key] for key in ("name", "origin") if key in group}, "boxes": pack_document(
                self.pallet, group["boxes"], self.rules, preserve_all_normals=True
            )["boxes"]} for group in (self.groups if groups is None else groups)
        ]}

    @staticmethod
    def group_key(group):
        data = json.dumps(group, sort_keys=True, separators=(",", ":"))
        return sha256(data.encode("utf-8")).hexdigest()

    def persist_groups(self, groups):
        self.groups = groups
        try:
            project_ids = {id(group) for group in self.project_group_keys.values()}
            local_groups = [group for group in groups if id(group) not in project_ids]
            if local_groups:
                window.localStorage.setItem(GROUP_KEY, json.dumps(self.group_data(local_groups), separators=(",", ":")))
            else:
                window.localStorage.removeItem(GROUP_KEY)
            if self.hidden_project_groups:
                window.localStorage.setItem(PROJECT_GROUPS_HIDDEN_KEY, json.dumps(sorted(self.hidden_project_groups)))
            self.group_warning = ""
        except Exception:
            self.group_warning = "Browser storage is unavailable or full. Export the groups to keep them."
        self.render_mode()
        self.render()

    def save_group(self, name):
        if not 1 <= len(name) <= 80 or not self.selection:
            raise ValueError("Select boxes and enter a group name of 1–80 characters.")
        boxes = self.selected_boxes()
        keys = {box["batch"] for box in boxes if box.get("kind") in MARKERS}
        selected_ids = {box["id"] for box in boxes}
        boxes += [box for box in self.boxes if box["id"] not in selected_ids and box.get("kind") in MARKERS
                  and box["batch"] in keys]
        origin = bounds([box for box in boxes if box.get("kind") != SUBSTITUTE])[0]
        group = {"name": name, "origin": origin, "boxes": normalized(boxes)}
        for box in group["boxes"]:
            self.validate_extents(box)
        self.active_groups.add(len(self.groups))
        self.persist_groups([*self.groups, group])
        self.notice(self.group_warning or f"Saved group “{name}”.", bool(self.group_warning))

    def remove_group(self, index):
        key = self.group_key(self.groups[index])
        if key in self.project_group_keys:
            self.hidden_project_groups.add(key)
        self.active_groups = {i - (i > index) for i in self.active_groups if i != index}
        self.persist_groups([group for i, group in enumerate(self.groups) if i != index])
        self.notice(self.group_warning or "Group deleted.", bool(self.group_warning))

    def export_groups(self, index=None):
        if self.groups:
            self.export_selection = self.groups if index is None else [self.groups[index]]
            if index is None:
                self.export_filename = "pallet-groups.json"
            else:
                name = "".join(char if char.isalnum() else "-" for char in self.groups[index]["name"][:64]).strip("-")
                self.export_filename = f"pallet-group-{name or index + 1}.json"
            self.open_dialog("export-groups")

    def chosen_groups(self):
        return [group for i, group in enumerate(self.groups) if i in self.active_groups]

    def group_types(self):
        return tuple(dict.fromkeys(box["type"] for group in self.chosen_groups() for box in group["boxes"]))

    def group_quantities(self):
        return {name: self.group_targets.get(name, 0) for name in self.group_types()}

    def render_groups(self):
        el("groups-empty").hidden = bool(self.groups)
        rows = []
        for i, group in enumerate(self.groups):
            name = escape(group["name"])
            size = len(group["boxes"])
            dynamic = any(box.get("kind") == SPAWNER for box in group["boxes"])
            checkbox = (f'<input type="checkbox" data-index="{i}" data-group-action="choose"'
                        f' aria-label="Include {name} as a candidate" {"checked" if i in self.active_groups else ""}>'
                        if self.mode in ("groups", "batch") else "")
            calculate = (f'<button class="button subtle" data-index="{i}" data-group-action="calculate"'
                         f' title="Calculate and add {name}">Calculate</button>' if dynamic else "")
            rows.append(f'<div class="saved-group"><label>{checkbox}<span><b>{name}</b>'
                        f'<small>{size} item{"s" if size != 1 else ""}{" · Dynamic" if dynamic else ""}</small>'
                        f'</span></label><div class="workspace-actions">'
                        f'<button class="button subtle" data-index="{i}" data-group-action="add"'
                        f' title="Add {name}">Add</button>{calculate}'
                        f'<button class="button subtle" data-index="{i}" data-group-action="export"'
                        f' aria-label="Export {name}">Export</button>'
                        f'<button class="button subtle danger" data-index="{i}" data-group-action="delete"'
                        f' aria-label="Delete {name}">×</button></div></div>')
        el("group-list").innerHTML = "".join(rows)

    def group_change(self, event):
        checkbox = event.target
        if str(checkbox.dataset.groupAction) == "choose":
            index = int(checkbox.dataset.index)
            if checkbox.checked:
                self.active_groups.add(index)
            else:
                self.active_groups.discard(index)
            self.render_counts()

    def group_click(self, event):
        button = event.target.closest("button[data-group-action]")
        if button is None or self.working:
            return
        index = int(button.dataset.index)
        action = str(button.dataset.groupAction)
        if action == "add":
            try:
                group = self.groups[index]
                self.add_group(group["boxes"], desired=group.get("origin"))
            except ValueError as error:
                self.notice(str(error), True)
        elif action == "export":
            self.export_groups(index)
        elif action in ("calculate", "delete"):
            self.dialog_group = index
            self.open_dialog("resolve-group" if action == "calculate" else "delete-group")

    def add_group(self, boxes, cap=None, *, desired=None):
        if not self.can_add(boxes):
            raise ValueError("This group exceeds the available box quota.")
        self.finish_drag(False)
        self.finish_face(False)
        if not self.force and template_overlaps(boxes):
            raise ValueError("This group contains overlaps. Enable Allow Overlap to place it.")
        if desired is None:
            box = self.box()
            desired = (*box["corner_pos"][:2], upper(box)[2]) if box else (0, 0, 0)
        moved = next(placements(boxes, self.boxes, self.pallet, cap, desired=desired, force=self.force), None)
        if moved is None:
            raise ValueError("No supported position was found for this group.")
        self.append(moved)

    def calculate_spawners(self, as_group):
        template = self.groups[self.dialog_group]["boxes"] if as_group else self.boxes
        fixed = solid_counts(template)
        names = dict.fromkeys(box["type"] for box in template)
        requested = {name: input_integer(f"stock-{i}", fixed[name], 300) for i, name in enumerate(names)}
        self.persist_stock(requested)
        total = sum(requested.values())
        if not 0 < total <= 300:
            raise ValueError("Enter a total of 1–300 parcels.")
        cap = input_integer("stock-height", 1, 10000)
        self.persist_load_height(cap)
        boxes, remaining = resolve_template(template, requested, cap, self.pallet, movable=as_group)
        if not boxes:
            raise ValueError("No parcels fit this template and height limit.")
        fresh = self.assign_ids(boxes, [])
        if not self.force and overlapping_ids(fresh):
            raise ValueError("The expanded columns overlap other boxes. Adjust the template and try again.")
        if as_group:
            self.add_group(fresh, cap, desired=self.groups[self.dialog_group].get("origin"))
        else:
            if self.mode == "quota" and any(n > self.quotas.get(name, 0)
                                            for name, n in solid_counts(fresh).items()):
                raise ValueError("The calculated pallet exceeds the available box quota.")
            for box in fresh:
                self.validate_extents(box)
            self.commit(fresh, selected=fresh[0]["id"], fit=True)
        self.generation_notice(fresh, total, remaining)

    def generation_notice(self, boxes, total, missing, used=()):
        shortfall = ", ".join(f"{count} {name}" for name, count in sorted(missing.items()))
        message = (f"Packed {len(boxes)} of {total}. Remaining: {shortfall}." if missing
                   else f"Packed all {total} requested parcels.")
        if used:
            names = ", ".join(used[:4])
            if len(used) > 4:
                names += f" + {len(used) - 4} more"
            message += f" Groups: {names}."
        self.notice(message, bool(missing))

    def render_batch_ranges(self):
        types = self.group_types()
        fields = el("batch-count-fields")
        if not types:
            fields.innerHTML = '<p class="muted">Check saved groups to set box ranges.</p>'
            return
        rows = ['<strong>Box type</strong><strong>Min</strong><strong>Max</strong>']
        for index, name in enumerate(types):
            lower, upper = self.batch_ranges.get(name, ("0", "0"))
            rows.append(f'<span>{escape(name)}</span>')
            for bound, value in (("min", lower), ("max", upper)):
                rows.append(f'<input id="batch-{bound}-{index}" data-type="{escape(name)}" data-bound="{bound}"'
                            f' aria-label="{escape(name)} {bound}" type="number" min="0" max="300"'
                            f' step="1" value="{escape(value)}">')
        fields.innerHTML = "".join(rows)

    def batch_range_input(self, event):
        field = event.target
        name = str(field.dataset.type)
        lower, upper = self.batch_ranges.get(name, ("0", "0"))
        value = str(field.value)
        self.batch_ranges[name] = (value, upper) if field.dataset.bound == "min" else (lower, value)

    def batch_status(self, message):
        text("batch-status", message)
        el("batch-status").hidden = False

    def start_batch(self):
        if self.working or self.mode != "batch":
            return
        try:
            groups = self.chosen_groups()
            if not groups:
                raise ValueError("Check at least one saved group.")
            count = input_integer("batch-count", 1, 1000)
            ranges = {}
            for index, parcel_type in enumerate(self.group_types()):
                minimum = input_integer(f"batch-min-{index}", 0, 300)
                maximum = input_integer(f"batch-max-{index}", minimum, 300)
                ranges[parcel_type] = (minimum, maximum)
            maximum_total = sum(maximum for _, maximum in ranges.values())
            if not 1 <= maximum_total <= 300:
                raise ValueError("The sum of maximum counts must be between 1 and 300.")
            cap = input_integer("max-height", 1, 10000)
            names = batch_filenames(str(el("batch-name").value), count)
        except ValueError as error:
            self.batch_status(str(error))
            return
        # The picker must open directly from the click to retain browser user activation.
        folder = self.scene.chooseBatchFolder()
        self.finish_drag(False)
        self.finish_face(False)
        self.working = True
        self.batch_stopped = False
        self.batch_status("Choose a destination folder.")
        self.render()
        asyncio.ensure_future(self.run_batch(folder, names, ranges, cap, groups,
                                             bool(el("batch-mirror").checked)))

    def stop_batch(self):
        self.batch_stopped = True
        el("batch-stop").disabled = True
        self.batch_status("Stopping after the current step…")

    async def run_batch(self, folder_request, names, ranges, cap, groups, random_mirror):
        saved = partial = empty = unplaced = 0
        preview, recent = [], []
        can_pack = [name for name, (_, maximum) in ranges.items() if maximum > 0]
        rng = Random()
        try:
            folder_result = await folder_request
            if folder_result.cancelled:
                self.batch_status("Folder selection cancelled.")
                return
            if folder_result.error:
                raise ValueError(str(folder_result.error))
            folder = folder_result.handle
            if existing := await self.scene.existingBatchFile(folder, json.dumps(names)):
                raise ValueError(f"{existing} already exists. Change the pattern or choose another folder.")
            el("progress").max = len(names)
            el("progress").value = 0
            el("progress").hidden = el("batch-stop").hidden = False
            el("batch-stop").disabled = False
            for index in range(len(names)):
                if self.batch_stopped:
                    break
                counts = {name: rng.randint(lower, upper) for name, (lower, upper) in ranges.items()}
                target = sum(counts.values())
                if not target:
                    name = rng.choice(can_pack)
                    counts[name] = target = rng.randint(1, ranges[name][1])
                name = names[index]
                self.batch_status(f"{saved}/{len(names)} saved in {folder.name}. Packing {name} for {target} boxes.")
                plan = None
                steps = group_steps(groups, counts, self.pallet, cap, rng=rng, recent=recent)
                next_refresh = monotonic()
                while not self.batch_stopped:
                    try:
                        current, limit = next(steps)
                    except StopIteration as result:
                        plan = result.value
                        break
                    if monotonic() >= next_refresh:
                        el("progress").value = index + current / limit
                        await asyncio.sleep(.001)
                        next_refresh = monotonic() + .03
                if self.batch_stopped:
                    break
                boxes = self.assign_ids(plan.boxes, []) if plan else []
                if random_mirror:
                    for axis in (0, 1):
                        if rng.getrandbits(1):
                            boxes = mirrored(boxes, self.pallet, axis)
                data = pack_document(self.pallet, boxes, self.rules, preserve_all_normals=True)
                await self.scene.writeBatchFile(folder, name, json.dumps(data, ensure_ascii=False))
                preview = boxes
                saved += 1
                el("progress").value = index + 1
                missing = target - len(boxes)
                if missing:
                    partial += 1
                    empty += not boxes
                    unplaced += missing
                if plan:
                    used = tuple(sorted(groups[i]["name"] for i in plan.used))
                    recent = [*recent[-11:], (used, plan.signature)]
            label = "Batch stopped." if self.batch_stopped else "Batch finished."
            details = f" {partial} incomplete ({empty} empty), {unplaced} boxes unplaced." if partial else ""
            self.batch_status(f"{label} {saved}/{len(names)} pallets saved in {folder.name}.{details}")
        except Exception as error:
            self.batch_status(f"{saved}/{len(names)} pallets saved. {error}")
        finally:
            self.working = False
            el("progress").hidden = el("batch-stop").hidden = True
            el("progress").max = 1
            if saved:
                self.commit(preview, name=names[saved - 1][:-5],
                            selected=preview[0]["id"] if preview else None, fit=True)
            self.render_mode()
            self.render()

    async def generate(self):
        if self.working or self.mode != "groups":
            return
        self.finish_drag(False)
        self.finish_face(False)
        self.working = True
        el("progress").hidden = False
        el("progress").value = 0
        self.render()
        text("generate-label", "Packing…")
        try:
            cap = input_integer("max-height", 1, 10000)
            groups = self.chosen_groups()
            if not groups:
                raise ValueError("Choose at least one saved group to generate a pallet.")
            counts = {}
            for field in all_elements("#count-fields input"):
                name = str(field.dataset.type)
                value = str(field.value)
                if not value.isdecimal():
                    raise ValueError(f"Enter a nonnegative whole count for {name}.")
                counts[name] = integer(int(value), f"{name} count")
            self.group_targets.update(counts)
            counts = {name: count for name, count in counts.items() if count}
            total = sum(counts.values())
            if not total:
                raise ValueError("Set a positive count for at least one parcel type.")
            if total > 300:
                raise ValueError("The browser generator accepts up to 300 boxes per run.")
            await asyncio.sleep(.01)
            steps = group_steps(groups, counts, self.pallet, cap, recent=tuple(self.recent_group_layouts))
            next_refresh = monotonic()
            while True:
                try:
                    current, maximum = next(steps)
                except StopIteration as result:
                    planned = result.value
                    break
                if monotonic() >= next_refresh:
                    el("progress").value = current / maximum
                    await asyncio.sleep(.001)
                    next_refresh = monotonic() + .03
            if planned and planned.boxes:
                used = tuple(groups[i]["name"] for i in planned.used)
                boxes = self.assign_ids(planned.boxes, [])
                self.commit(boxes, name="Pallet from saved groups", selected=boxes[0]["id"], fit=True)
                self.recent_group_layouts.append((tuple(sorted(used)), planned.signature))
                del self.recent_group_layouts[:-12]
                self.generation_notice(boxes, total, planned.missing, used)
            else:
                self.notice("No candidate group fit both the requested counts and the available pallet space.", True)
        except ValueError as error:
            self.notice(str(error), True)
        except Exception as error:
            self.notice(f"Packing failed. {error}", True)
            window.console.error(str(error))
        finally:
            self.working = False
            el("progress").hidden = True
            text("generate-label", "Generate pallet")
            self.render_mode()
            self.render()


async def fetch_spec(url):
    response = await pyfetch(url, cache="no-store")
    if not response.ok:
        raise ValueError(f"HTTP {response.status}")
    return read_spec(json.loads(await response.bytes()))


async def startup_spec():
    url = str(window.URL.new("./boxes_spec.json?v=24", document.baseURI).href)
    try:
        spec = await asyncio.wait_for(fetch_spec(url), timeout=8)
    except Exception as error:
        reason = "request timed out" if isinstance(error, TimeoutError) else str(error)
        window.console.warn(f"Using built-in box specification. {url}: {reason}")
        return read_spec(DEFAULT_SPEC), f"Using default box types. boxes_spec.json could not be loaded. {reason}"
    return spec, None


async def startup_group_library():
    for name in ("groups.json", "pallet-groups.json"):
        url = str(window.URL.new(f"./{name}", document.baseURI).href)
        try:
            response = await asyncio.wait_for(pyfetch(url, cache="no-store"), timeout=5)
            if response.status == 404:
                continue
            if not response.ok:
                raise ValueError(f"HTTP {response.status}")
            return json.loads(await response.bytes()), None
        except Exception as error:
            window.console.warn(f"Could not load {url}: {error}")
            return None, f"The project group library {name} could not be loaded."
    return None, None


async def boot():
    try:
        if startup_error is not None:
            raise startup_error
        # ES modules and Pyodide initialize independently.
        while not hasattr(window, "palletScene"):
            if getattr(window, "palletSceneError", False):
                return
            await asyncio.sleep(.04)
        (spec, warning), (project_library, library_warning) = await asyncio.gather(startup_spec(), startup_group_library())
        global studio
        studio = Studio(spec, window.palletScene, project_library)
        if warning or library_warning:
            studio.notice(" ".join(filter(None, (warning, library_warning))), True)
    except Exception as error:
        el("boot").classList.add("failed")
        text("boot-message", f"Workspace initialization failed. {error}")
        raise


await boot()
