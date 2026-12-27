# ADR-0030 · A tab’s working selection

Accepted · 27 December 2026

Water may use a battery reading even when the battery gauge lives on Energy. A background job may have no pane at all. Counting visible panels misses both relationships.

Store a tab’s optional device, project and collection selection separately from its layout. A project can have one display home and appear in other selections. A field warning belongs to the tab and device. A collection link includes its generation so replacing a collection cannot reconnect the link. Existing tabs start without a selection.

Reusing the owner field would change access. Reusing the placement tables would lose selections every time the dashboard saves its layout. Instead, the two writes share a revision and use separate tables. This means concurrent edits on different tabs can still conflict.

[Existing authority rules](0019-resource-authorization-and-automation-authority.md) continue to govern people and running projects. In particular, removing a pane can still remove access even when a display link remains. Changing those rules needs a comparison of actual grants, script inputs, published APIs and event consumers. Revisit this decision if authors need to transfer execution responsibility or share a limited output with someone who cannot already read the project.

See [Tab resources](../reference/dashboard.md#tab-resources), [the layout API](../reference/api.md#platform-and-layout) and [the upgrade procedure](../reference/operations.md#backups-and-upgrades).
