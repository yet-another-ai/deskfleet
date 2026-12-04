// A UI reload reads account status and then a Team list. Two overlapping
// reloads may complete in either order as the user signs out or switches.
module client_roster_reload {
  type UI = { latest: int, user: int, roster: int, first: str, second: str }
  var ui: UI
  action init = ui' = { latest: 0, user: 1, roster: 1, first: "idle", second: "idle" }
  action start_first = all { ui.latest == 0, ui' = ui.with("latest", 1).with("first", "status") }
  action start_second = all { ui.latest == 1, ui' = ui.with("latest", 2).with("second", "status") }
  action first_status = all {
    ui.first == "status",
    ui' = if (ui.latest == 1) ui.with("first", "teams") else ui.with("first", "done"),
  }
  action first_teams = all {
    ui.first == "teams",
    ui' = if (ui.latest == 1) ui.with("roster", 1).with("first", "done") else ui.with("first", "done"),
  }
  action second_status(user: int): bool = all {
    ui.second == "status", ui' = ui.with("user", user).with("roster", 0)
      .with("second", if (user == 0) "done" else "teams"),
  }
  action second_teams = all { ui.second == "teams", ui' = ui.with("roster", 2).with("second", "done") }
  action step = any { start_first, start_second, first_status, first_teams,
    second_status(0), second_status(2), second_teams, ui' = ui }
  val inv_roster_matches_account = ui.roster == 0 or ui.roster == ui.user
  run old_team_list_after_logout = init.then(start_first).then(first_status).then(start_second)
    .then(second_status(0)).then(first_teams).expect(ui.user == 0 and ui.roster == 0)
  run old_status_after_account_replacement = init.then(start_first).then(start_second)
    .then(second_status(2)).then(second_teams).then(first_status).expect(ui.user == 2 and ui.roster == 2)
}
