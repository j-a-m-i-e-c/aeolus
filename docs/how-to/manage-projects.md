# Move or restore an Automation Project

Use a local admin account. Start with the [manual reading example](../../README.md#automation-projects) on test installations. Keep equipment disconnected while learning the workflow.

## Move a project

Use this when a second installation needs its own copy of a project. The package contains source and declarations. Plan separately for local device choices, access, data and history.

1. On the original site, open **Automation List**. You can add it to an admin tab via **Browse Panes**. Find the script automation and select **Export package**. If asked, review its package identity, version and device roles. Saving that information advances the revision. Export the revision you intended to share.
2. On the destination, open **Library** and import the `.aeolus-project.json` file. Check the identity, files, trigger, required connectors and device roles. A checksum can confirm the package contents agree with its manifest. Read the source before trusting its behaviour.
3. Choose **Add to Library**, then **Install**. Review the suggested trigger for this site and choose the local devices. Installation creates a new, disabled copy. If the response is lost, use **Check installation** before creating another copy.
4. Open **Review and enable…** for that copy. Check its source, trigger and saved bindings. Review who will have access and any actions it may take. Only confirm and enable when ready for those actions. If the revision changes, review again.
5. Verify the installed copy in **Automation List**. Check [event subscriptions](connect-automation-events.md), [LAN HTTP permission](../reference/automations.md#local-http-for-automation-projects) and [published endpoints](../reference/project-apis.md#publishing-and-access-in-the-editor) separately. Approve only what this installation needs.

**Where is the panel?** [Installation and dashboard placement](../reference/dashboard.md#library) are separate. An imported UI does not appear on a tab automatically. **New Automation** creates a different project. Check the destination tab's permissions before linking a project to it.

## Restore a retained version

Use this when a change to a project's source caused a problem on the same installation. For a practice run, save a second version of the manual reading example with different text for both button states. Leave its trigger set to **None**.

1. On the automation pane select **History**. Find the version marked **Active**. Choose **Review version** for the earlier version you want.
2. Open the changed files. Read the diff and compare the proposed code with the state the project holds **today**. Review the current trigger, which is kept by default. Only select the historical trigger if you want that change too.
3. Review roles and event approvals. Current bindings survive for roles the restored source still declares. Removed roles lose their bindings. New roles have no automatic assignment. If a required binding is missing, resolve it or review the option to restore disabled.
4. Explain why you are restoring, then choose **Restore version** for the version you reviewed. If the project changed, reopen the review. After a lost response, check History before attempting another restore.
5. Confirm a **new version** is active with the expected running or disabled status. In the exercise, version 1 restored over version 2 becomes version 3. Check the label and the saved reading. For a site project, verify the next expected run and its evidence.

A restore leaves current readings, saved state, command history and the published API snapshot in place. It cannot undo commands already sent. A project that had LAN access still has the same installation ID. Review that permission before restoring older code.

See [Deployment history](../architecture/project-deployments.md#d3-as-built) for how Aeolus handles in-flight work and [Operations](../reference/operations.md) for database and keyring recovery.
