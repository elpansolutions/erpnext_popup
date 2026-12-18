frappe.provide("rrs_customizations");

(function () {
	const AUTOSAVE_DOCTYPES = ["Purchase Invoice", "Sales Invoice", "Delivery Note"];
	const AUTOSAVE_INTERVAL_MS = 10000;

	function is_row_populated(row) {
		return Boolean(row && (row.item_code || row.item_name));
	}

	function row_has_missing_mandatory(row) {
		if (!row || !row.doctype) return false;
		const fields_dict = frappe.meta.get_docfield_copy(row.doctype, row.name) || {};
		const docfields = frappe.meta.docfield_list[row.doctype] || [];

		for (const docfield of docfields) {
			if (!docfield.fieldname) continue;
			const df = fields_dict[docfield.fieldname];
			if (!df || (!df.reqd && !df.mandatory_depends_on)) continue;

			if (
				is_docfield_mandatory(row, df) &&
				!frappe.model.has_value(row.doctype, row.name, df.fieldname)
			) {
				return true;
			}
		}
		return false;
	}

	function parent_has_missing_mandatory(frm) {
		if (!frm.doc || frm.doc.docstatus === 2) return false;

		if (frm.is_new() && frm.meta && frm.meta.autoname === "Prompt" && !frm.doc.__newname) {
			return true;
		}

		const all_docs = frappe.model.get_all_docs(frm.doc) || [];
		for (const doc of all_docs) {
			// Child items in `items` are checked per-row by get_item_cutoff_index.
			if (doc.parentfield === "items") continue;

			const fields_dict = frappe.meta.get_docfield_copy(doc.doctype, doc.name) || {};
			const docfields = frappe.meta.docfield_list[doc.doctype] || [];

			for (const docfield of docfields) {
				if (!docfield.fieldname) continue;
				const df = fields_dict[docfield.fieldname];
				if (!df || (!df.reqd && !df.mandatory_depends_on)) continue;

				if (
					is_docfield_mandatory(doc, df) &&
					!frappe.model.has_value(doc.doctype, doc.name, df.fieldname)
				) {
					return true;
				}
			}
		}

		return false;
	}

	function is_user_editing_item(frm) {
		if (window.cur_dialog) return true;
		if (frappe.ui.open_dialogs && frappe.ui.open_dialogs.length > 0) return true;
		if ($(".modal.show, .modal.in").length > 0) return true;
		if ($(".awesomplete > ul:not([hidden])").length > 0) return true;
		if (typeof $ !== "undefined" && $.active > 0) return true;
		if (frm.__autosave_last_input_at && Date.now() - frm.__autosave_last_input_at < 1500) {
			return true;
		}
		if (typeof frm.open_grid_row === "function" && frm.open_grid_row()) {
			return true;
		}
		return false;
	}

	function get_active_item_index(frm) {
		if (typeof frm.open_grid_row === "function") {
			const open_row = frm.open_grid_row();
			if (open_row && open_row.doc && open_row.doc.parentfield === "items" && open_row.doc.idx) {
				return open_row.doc.idx - 1;
			}
		}

		if (document.activeElement && frm.wrapper && frm.wrapper.contains(document.activeElement)) {
			const $grid_row = $(document.activeElement).closest('[data-fieldname="items"] .grid-row[data-idx]');
			if ($grid_row.length) {
				const idx = parseInt($grid_row.attr("data-idx"), 10);
				if (!isNaN(idx) && idx > 0) {
					return idx - 1;
				}
			}
		}

		return -1;
	}

	/**
	 * Returns how many leading rows in `frm.doc.items` are safe and complete to save.
	 * If the user is in the middle of adding/editing an item or has a popup open
	 * (e.g. Sales Pricing Assistant / Purchase Batch Assistant), only rows before the
	 * in-progress item are included.
	 */
	function get_safe_item_count(frm) {
		const items = (frm.doc && frm.doc.items) || [];
		if (!Array.isArray(items) || items.length === 0) return 0;

		let cutoff = items.length;

		// Stop before the first unpopulated or incomplete row.
		for (let i = 0; i < items.length; i++) {
			if (!is_row_populated(items[i]) || row_has_missing_mandatory(items[i])) {
				cutoff = Math.min(cutoff, i);
				break;
			}
		}

		// If the user is actively editing/typing or a popup/AJAX fetch is open,
		// exclude the active item row (or the last populated item if no specific row is focused).
		if (is_user_editing_item(frm)) {
			const active_idx = get_active_item_index(frm);
			if (active_idx >= 0) {
				cutoff = Math.min(cutoff, active_idx);
			} else {
				let last_populated = -1;
				for (let i = cutoff - 1; i >= 0; i--) {
					if (is_row_populated(items[i])) {
						last_populated = i;
						break;
					}
				}
				if (last_populated >= 0) {
					cutoff = Math.min(cutoff, last_populated);
				}
			}
		}

		return Math.max(0, cutoff);
	}

	function can_autosave(frm) {
		if (!frm || !frm.doc) return false;
		if (frm.doc.docstatus !== 0) return false;
		if (frm.save_disabled || frm.read_only) return false;
		if (cur_frm !== frm) return false;
		if (!frm.wrapper || !document.body.contains(frm.wrapper) || !$(frm.wrapper).is(":visible")) {
			return false;
		}
		if (!frm.is_dirty()) return false;
		if (frappe.ui.form.is_saving || frm.__autosave_in_progress) return false;

		if (frm.perm && frm.perm[0]) {
			const has_perm = frm.is_new()
				? Boolean(frm.perm[0].create || frm.perm[0].write)
				: Boolean(frm.perm[0].write);
			if (!has_perm) return false;
		}

		if (parent_has_missing_mandatory(frm)) return false;

		return get_safe_item_count(frm) > 0;
	}

	function build_doc_payload(frm, safe_count) {
		const clone = JSON.parse(JSON.stringify(frm.doc));
		clone.items = (clone.items || []).slice(0, safe_count);
		return clone;
	}

	function get_payload_fingerprint(doc) {
		const copy = Object.assign({}, doc);
		delete copy.modified;
		delete copy.__unsaved;
		delete copy.__last_sync_on;
		return JSON.stringify(copy);
	}

	function sync_saved_doc_in_place(frm, saved_doc, sent_item_names, had_omitted_rows, save_started_at) {
		const old_name = frm.doc.name;
		const was_new = Boolean(frm.doc.__islocal);

		if (was_new && saved_doc.name && saved_doc.name !== old_name) {
			frappe.model.new_names[old_name] = saved_doc.name;
			frappe.model.rename_doc_in_locals(frm.doctype, old_name, saved_doc.name);
			if (!locals[frm.doctype]) locals[frm.doctype] = {};
			locals[frm.doctype][saved_doc.name] = frm.doc;

			if (frappe.model.docinfo[frm.doctype] && frappe.model.docinfo[frm.doctype][old_name]) {
				frappe.model.docinfo[frm.doctype][saved_doc.name] = frappe.model.docinfo[frm.doctype][old_name];
				delete frappe.model.docinfo[frm.doctype][old_name];
			}

			frm.doc.name = saved_doc.name;
			frm.docname = saved_doc.name;
			delete frm.doc.__islocal;

			if (frm.opendocs && frm.opendocs[old_name]) {
				delete frm.opendocs[old_name];
				frm.opendocs[saved_doc.name] = true;
			}

			// Update parent references on all local child rows (including omitted in-progress rows).
			for (const fieldname of Object.keys(frm.doc)) {
				const val = frm.doc[fieldname];
				if (Array.isArray(val)) {
					val.forEach((child) => {
						if (child && typeof child === "object") {
							child.parent = saved_doc.name;
						}
					});
				}
			}

			if (window.history && window.history.replaceState && frappe.router) {
				const new_path = `/app/${frappe.router.slug(frm.doctype)}/${encodeURIComponent(saved_doc.name)}`;
				window.history.replaceState(null, null, new_path);
			}
		}

		frm.doc.modified = saved_doc.modified;
		frm.doc.modified_by = saved_doc.modified_by;
		frm.doc.__last_sync_on = new Date();

		const sync_child_row = (l_row, s_row) => {
			if (!l_row || !s_row) return;
			if (s_row.name && l_row.name !== s_row.name) {
				const old_row_name = l_row.name;
				if (locals[l_row.doctype]) {
					delete locals[l_row.doctype][old_row_name];
					locals[l_row.doctype][s_row.name] = l_row;
				}
				const dc = frappe.meta.docfield_copy[l_row.doctype];
				if (dc && dc[old_row_name]) {
					dc[s_row.name] = dc[old_row_name];
					delete dc[old_row_name];
				}
				l_row.name = s_row.name;
			}
			l_row.parent = saved_doc.name;
			l_row.modified = s_row.modified;
			delete l_row.__islocal;
			delete l_row.__unsaved;
		};

		// Sync saved item rows only if they still match the rows sent in this request.
		const saved_items = saved_doc.items || [];
		const local_items = frm.doc.items || [];
		for (let i = 0; i < sent_item_names.length && i < saved_items.length && i < local_items.length; i++) {
			if (local_items[i] && local_items[i].name === sent_item_names[i]) {
				sync_child_row(local_items[i], saved_items[i]);
			}
		}

		// Sync other child tables (e.g. taxes, payment_schedule) so their DB names stay in sync.
		for (const fieldname of Object.keys(saved_doc)) {
			if (fieldname === "items") continue;
			const saved_table = saved_doc[fieldname];
			const local_table = frm.doc[fieldname];
			if (Array.isArray(saved_table) && Array.isArray(local_table) && saved_table.length === local_table.length) {
				for (let i = 0; i < saved_table.length; i++) {
					sync_child_row(local_table[i], saved_table[i]);
				}
			}
		}

		const edited_during_flight =
			frm.__autosave_last_dirty_at && frm.__autosave_last_dirty_at > save_started_at;

		if (had_omitted_rows || edited_during_flight) {
			frm.doc.__unsaved = 1;
		} else {
			delete frm.doc.__unsaved;
			removeEventListener("beforeunload", frm.beforeUnloadListener, { capture: true });
			$(frm.wrapper).attr("data-state", "clean");
		}

		if (frm.toolbar) {
			frm.toolbar.set_indicator();
			frm.toolbar.set_primary_action();
		}
	}

	function perform_background_save(frm) {
		if (!can_autosave(frm)) return;

		const total_items = (frm.doc.items || []).length;
		const safe_count = get_safe_item_count(frm);
		if (safe_count <= 0) return;

		const had_omitted_rows = safe_count < total_items;
		const payload_doc = build_doc_payload(frm, safe_count);
		const sent_item_names = (payload_doc.items || []).map((r) => r.name);
		const fingerprint = get_payload_fingerprint(payload_doc);

		// Skip redundant save if completed items and header haven't changed since last autosave.
		if (had_omitted_rows && frm.__autosave_last_saved_payload === fingerprint) {
			return;
		}

		frm.__autosave_in_progress = true;
		frappe.ui.form.is_saving = true;
		const save_started_at = Date.now();

		if (frm.is_new()) {
			frappe.ui.form.remove_old_form_route();
		}

		$.ajax({
			url: "/api/method/frappe.desk.form.save.savedocs",
			type: "POST",
			dataType: "json",
			headers: {
				"X-Frappe-CSRF-Token": frappe.csrf_token,
			},
			data: {
				doc: JSON.stringify(payload_doc),
				action: "Save",
			},
			success: function (r) {
				if (r && !r.exc && Array.isArray(r.docs) && r.docs[0]) {
					sync_saved_doc_in_place(frm, r.docs[0], sent_item_names, had_omitted_rows, save_started_at);
					frm.__autosave_last_saved_payload = get_payload_fingerprint(
						build_doc_payload(frm, safe_count)
					);
				}
			},
			error: function () {
				// Fail silently in background; manual Save/Submit will surface any validation errors.
			},
			complete: function () {
				frm.__autosave_in_progress = false;
				frappe.ui.form.is_saving = false;
			},
		});
	}

	function setup_autosave(frm) {
		if (!frm.__autosave_dirty_bound && frm.wrapper) {
			frm.__autosave_dirty_bound = true;
			$(frm.wrapper).on("dirty.rrs_autosave", function () {
				frm.__autosave_last_dirty_at = Date.now();
			});
			$(frm.wrapper).on("input.rrs_autosave keydown.rrs_autosave", "input, textarea, select", function () {
				frm.__autosave_last_input_at = Date.now();
			});
		}

		if (frm.__autosave_timer) {
			return;
		}

		frm.__autosave_timer = setInterval(function () {
			if (!frm.wrapper || !document.body.contains(frm.wrapper)) {
				clearInterval(frm.__autosave_timer);
				frm.__autosave_timer = null;
				return;
			}
			perform_background_save(frm);
		}, AUTOSAVE_INTERVAL_MS);

		if (frm.page && frm.page.wrapper && !frm.__autosave_hide_bound) {
			frm.__autosave_hide_bound = true;
			$(frm.page.wrapper).on("hide.rrs_autosave", function () {
				if (frm.__autosave_timer) {
					clearInterval(frm.__autosave_timer);
					frm.__autosave_timer = null;
				}
			});
		}
	}

	AUTOSAVE_DOCTYPES.forEach(function (doctype) {
		frappe.ui.form.on(doctype, {
			refresh: function (frm) {
				setup_autosave(frm);
			},
		});
	});
})();
