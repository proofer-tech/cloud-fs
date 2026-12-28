// PowerShell(pwsh 7)에 비교하는 시나리오. 표 서식은 객체마다 달라서, 문자열이 나오는 꼴로 비교한다.

import assert from "node:assert/strict";

import { sortLines, type Scenario } from "./harness.js";

const same = (command: string, extra: Partial<Scenario> = {}): Scenario => ({ command, ...extra });

export const POWERSHELL: Scenario[] = [
  // 위치와 탐색
  same("Get-Location | Select-Object -ExpandProperty Path"),
  same("Set-Location sub; Get-ChildItem -Name"),
  same("Get-ChildItem -Name", { normalize: sortLines }),
  same("Get-ChildItem sub -Name -Filter *.md"),
  same("Get-ChildItem -Recurse -Name -File", { normalize: sortLines }),
  same("Get-Item a.txt | Select-Object -ExpandProperty Name"),
  same("Get-Item a.txt | Select-Object -ExpandProperty Length"),
  same("Get-ItemProperty a.txt | Select-Object -ExpandProperty Length"),
  same("Resolve-Path a.txt | Select-Object -ExpandProperty Path"),
  same("Split-Path sub/b.md; Split-Path sub/b.md -Leaf"),
  same("Join-Path sub b.md"),
  same("Test-Path a.txt; Test-Path nope; Test-Path sub -PathType Container"),
  // 읽기
  same("Get-Content a.txt, 한글.txt"),
  same("Get-Content a.txt -TotalCount 2; Get-Content a.txt -Tail 1"),
  same("Get-Content nope"),
  same("Get-Content a.txt | Measure-Object -Line | Select-Object -ExpandProperty Lines"),
  same("Select-String -Pattern a -Path a.txt | Select-Object -ExpandProperty LineNumber"),
  same("Select-String beta sub/b.md | Select-Object -ExpandProperty Line"),
  same("Get-FileHash a.txt | Select-Object -ExpandProperty Hash"),
  same("Get-FileHash a.txt -Algorithm MD5 | Select-Object -ExpandProperty Hash"),
  // 객체 필터
  same("Get-ChildItem sub | Sort-Object Name -Descending | Select-Object -ExpandProperty Name"),
  same("Get-ChildItem -File | Where-Object Length -gt 10 | Sort-Object Length, Name | Select-Object -ExpandProperty Name"),
  same("Get-ChildItem -File | Where-Object { $_.Name -like '*.txt' } | Sort-Object Name | Select-Object -First 2 -ExpandProperty Name"),
  same("Get-Content num.txt | Sort-Object -Unique"),
  same("Write-Output one two"),
  // 쓰기
  same("Set-Content new.txt hi; Add-Content new.txt there; Get-Content new.txt"),
  same("'x' > r.txt; 'y' >> r.txt"),
  same("Get-Content num.txt | Out-File o.txt"),
  same("Get-Content num.txt | Tee-Object t.txt"),
  same("Get-Content num.txt | Out-Null"),
  same("(Get-Content a.txt) -replace 'beta','BETA' | Set-Content a.txt"),
  same("(Get-Content a.txt) -replace '(\\w)a$','${1}A-$0'; (Get-Content a.txt) -join ','"),
  same("(Get-Content a.txt -Raw) -replace 'a\\r?\\nb','+' | Set-Content a.txt -NoNewline"),
  same("New-Item empty.txt | Out-Null; New-Item -ItemType Directory d1 | Out-Null"),
  // 리눅스 pwsh 의 mkdir 은 /usr/bin/mkdir 이라 윈도우의 mkdir 과 같은 뜻의 cmdlet 으로 부른다.
  same("mkdir d2/d3 | Out-Null", { real: "New-Item -ItemType Directory -Force d2/d3 | Out-Null" }),
  same("md d4 | Out-Null", { real: "New-Item -ItemType Directory d4 | Out-Null" }),
  same("New-Item a.txt"),
  // 복사, 이동, 삭제
  same("Copy-Item a.txt copy.txt; Copy-Item sub sub2 -Recurse"),
  same("Move-Item a.txt moved.txt; Move-Item num.txt sub"),
  same("Rename-Item a.txt renamed.txt"),
  same("Remove-Item a.txt; Remove-Item sub -Recurse; Remove-Item empty"),
  same("Remove-Item nope"),

  // 등급 B
  same("Get-Acl a.txt", {
    differs: {
      why: "권한은 읽기 전용 여부만 보인다. 리눅스 pwsh 에는 Get-Acl 이 없다",
      check: (_real, cfs) => {
        assert.equal(cfs.code, 0);
        assert.match(cfs.stdout, /a\.txt/);
      },
    },
  }),
];
